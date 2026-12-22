import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CoreManager } from "../qrc/manager.js";
import { collectSystemHealth, diagnoseSystem } from "../diagnostics/analyzer.js";
import {
  runRoomReadinessCheck,
  runSelfHeal,
  traceSignalPath,
} from "../diagnostics/selfHeal.js";

function jsonResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text" as const, text: `Error: ${message}` }],
  };
}

const coreIdSchema = z
  .string()
  .optional()
  .describe("ID of the connected Q-SYS Core. Optional when only one Core is connected.");

export function registerCoreTools(server: McpServer, manager: CoreManager): void {
  // --- Connection & Fleet Tools ---

  server.tool(
    "qsys_connect",
    "Connect to a Q-SYS Core or Q-SYS Designer Emulator over QRC (TCP port 1710). Supports multiple simultaneous Cores via unique coreId.",
    {
      coreId: z.string().default("default").describe("Unique name/ID for this Core connection (e.g. 'main-core', 'boardroom', 'emulator')."),
      host: z.string().describe("IP address or hostname of the Q-SYS Core or emulator."),
      port: z.number().int().min(1).max(65535).default(1710).describe("QRC TCP port (default 1710)."),
      username: z.string().optional().describe("Optional Core Access Control username."),
      password: z.string().optional().describe("Optional Core Access Control password."),
      readOnly: z.boolean().default(false).describe("If true, blocks all control writes and snapshot mutations on this Core."),
      maxGainDb: z.number().optional().describe("Optional safety ceiling in dB for gain/volume writes."),
    },
    async (args) => {
      try {
        const status = await manager.connect({
          id: args.coreId,
          host: args.host,
          port: args.port,
          username: args.username,
          password: args.password,
          readOnly: args.readOnly,
          maxGainDb: args.maxGainDb,
        });
        return jsonResult({
          connected: true,
          coreId: args.coreId,
          host: args.host,
          port: args.port,
          readOnly: args.readOnly,
          engineStatus: status,
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_disconnect",
    "Disconnect from one Q-SYS Core (by coreId) or all connected Cores.",
    {
      coreId: z.string().optional().describe("Core ID to disconnect. Omit to disconnect all Cores."),
    },
    async ({ coreId }) => {
      try {
        const disconnected = await manager.disconnect(coreId);
        return jsonResult({ disconnected });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_list_cores",
    "List all configured/connected Q-SYS Cores, their connection state, guardrails, and latest EngineStatus.",
    {},
    async () => {
      return jsonResult({ cores: manager.listCores() });
    }
  );

  // --- Status & Discovery Tools ---

  server.tool(
    "qsys_status",
    "Get live Q-SYS Core EngineStatus (platform, design name, Active/Standby state, status code/string) plus recent unsolicited status change history.",
    { coreId: coreIdSchema },
    async ({ coreId }) => {
      try {
        const { config, client } = manager.resolveCore(coreId);
        const status = await client.getStatus();
        return jsonResult({
          coreId: config.id,
          host: config.host,
          port: config.port ?? 1710,
          status,
          recentStatusHistory: client.statusHistory.slice(-10),
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_list_components",
    "Discover all externally accessible Named Components in the running Q-SYS design. Filter by name or type, or return names only to save context.",
    {
      coreId: coreIdSchema,
      nameFilter: z.string().optional().describe("Case-insensitive substring filter on component Name."),
      typeFilter: z.string().optional().describe("Case-insensitive substring filter on component Type."),
      namesOnly: z.boolean().default(false).describe("If true, returns only component names and types."),
    },
    async ({ coreId, nameFilter, typeFilter, namesOnly }) => {
      try {
        const { config, client } = manager.resolveCore(coreId);
        let components = await client.getComponents();
        if (nameFilter) {
          const nf = nameFilter.toLowerCase();
          components = components.filter((c) => c.Name.toLowerCase().includes(nf));
        }
        if (typeFilter) {
          const tf = typeFilter.toLowerCase();
          components = components.filter((c) => c.Type.toLowerCase().includes(tf));
        }
        return jsonResult({
          coreId: config.id,
          count: components.length,
          components: namesOnly
            ? components.map((c) => ({ Name: c.Name, Type: c.Type }))
            : components,
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_get_component_controls",
    "List all controls and their current values, strings, positions, types, and ranges for a specific Named Component.",
    {
      coreId: coreIdSchema,
      componentName: z.string().describe("Exact Code Name of the Named Component."),
    },
    async ({ coreId, componentName }) => {
      try {
        const { config, client } = manager.resolveCore(coreId);
        const result = await client.getComponentControls(componentName);
        return jsonResult({ coreId: config.id, ...result });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_get_component",
    "Read specific control values within a Named Component.",
    {
      coreId: coreIdSchema,
      componentName: z.string().describe("Exact Code Name of the Named Component."),
      controls: z.array(z.string()).min(1).describe("List of control names to read."),
    },
    async ({ coreId, componentName, controls }) => {
      try {
        const { config, client } = manager.resolveCore(coreId);
        const result = await client.getComponentValues(componentName, controls);
        return jsonResult({ coreId: config.id, ...result });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_get_control",
    "Read the current values of one or more top-level Named Controls.",
    {
      coreId: coreIdSchema,
      names: z.array(z.string()).min(1).describe("List of Named Control names."),
    },
    async ({ coreId, names }) => {
      try {
        const { config, client } = manager.resolveCore(coreId);
        const controls = await client.getNamedControls(names);
        return jsonResult({ coreId: config.id, controls });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // --- System Health & Diagnostics Tools ---

  server.tool(
    "qsys_get_system_health",
    "Scan the Q-SYS Core and all accessible Named Components to produce a unified health dashboard (OK/Compromised/Fault/Missing/Initializing + mute/clip/thermal/standby alerts).",
    {
      coreId: coreIdSchema,
      nameFilter: z.string().optional().describe("Optional substring filter to scope the health check to specific rooms/devices."),
    },
    async ({ coreId, nameFilter }) => {
      try {
        const { config, client } = manager.resolveCore(coreId);
        const report = await collectSystemHealth(client, { nameFilter });
        return jsonResult({ coreId: config.id, ...report });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_diagnose_system",
    "Run automated Q-SYS diagnostics across the Core and all devices. Identifies faults, missing peripherals, standby/muted stages, clipping, and thermal warnings, returning probable causes and concrete remediation tool calls.",
    {
      coreId: coreIdSchema,
      nameFilter: z.string().optional().describe("Optional substring filter to diagnose a specific room or subsystem."),
    },
    async ({ coreId, nameFilter }) => {
      try {
        const { config, client } = manager.resolveCore(coreId);
        const health = await collectSystemHealth(client, { nameFilter });
        const diagnosis = diagnoseSystem(health, client.statusHistory, config.id);
        return jsonResult({ coreId: config.id, ...diagnosis });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // --- Control Write & Remediation Tools ---

  server.tool(
    "qsys_set_control",
    "Set a Named Control value (number, string, or boolean) with an optional ramp time in seconds. Respects Core readOnly and maxGainDb guardrails and logs to the audit trail.",
    {
      coreId: coreIdSchema,
      name: z.string().describe("Exact name of the Named Control."),
      value: z.union([z.number(), z.string(), z.boolean()]).describe("Target value to set."),
      ramp: z.number().min(0).optional().describe("Optional ramp duration in seconds."),
    },
    async ({ coreId, name, value, ramp }) => {
      try {
        const core = manager.resolveCore(coreId);
        manager.assertWritable(core, name, value);

        let previousValue: unknown;
        try {
          const prev = await core.client.getNamedControls([name]);
          previousValue = prev[0];
        } catch {
          // Best-effort capture for audit log
        }

        const result = await core.client.setNamedControl(name, value, ramp);
        manager.recordAudit({
          coreId: core.config.id,
          action: "set_control",
          target: name,
          previousValue,
          newValue: { value, ramp },
        });
        return jsonResult({ coreId: core.config.id, updated: result });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_set_component",
    "Set one or more controls within a Named Component (with optional ramp times). Respects Core safety guardrails and records previous values in the audit log.",
    {
      coreId: coreIdSchema,
      componentName: z.string().describe("Exact Code Name of the Named Component."),
      controls: z
        .array(
          z.object({
            name: z.string().describe("Control name within the component."),
            value: z.union([z.number(), z.string(), z.boolean()]).optional().describe("Target value."),
            position: z.number().min(0).max(1).optional().describe("Optional normalized position (0.0 to 1.0)."),
            ramp: z.number().min(0).optional().describe("Optional ramp duration in seconds."),
          })
        )
        .min(1),
      returnValues: z
        .boolean()
        .default(false)
        .describe("If true, passes ResponseValues: true to Component.Set and returns authoritative post-write control states."),
    },
    async ({ coreId, componentName, controls, returnValues }) => {
      try {
        const core = manager.resolveCore(coreId);
        for (const ctrl of controls) {
          if (ctrl.value === undefined && ctrl.position === undefined) {
            throw new Error(
              `Control "${ctrl.name}" on "${componentName}" must specify at least one of value or position.`
            );
          }
          manager.assertWritable(core, `${componentName}.${ctrl.name}`, ctrl.value);
        }

        let previousValue: unknown;
        try {
          previousValue = await core.client.getComponentValues(
            componentName,
            controls.map((c) => c.name)
          );
        } catch {
          // Best-effort capture
        }

        const qrcControls = controls.map((c) => ({
          Name: c.name,
          ...(c.value !== undefined ? { Value: c.value } : {}),
          ...(c.position !== undefined ? { Position: c.position } : {}),
          ...(c.ramp !== undefined ? { Ramp: c.ramp } : {}),
        }));

        const result = returnValues
          ? await core.client.setComponentValues(componentName, qrcControls, { responseValues: true })
          : await core.client.setComponentValues(componentName, qrcControls);

        manager.recordAudit({
          coreId: core.config.id,
          action: "set_component",
          target: componentName,
          previousValue,
          newValue: controls,
        });
        return jsonResult({
          coreId: core.config.id,
          componentName,
          success: typeof result === "boolean" ? result : true,
          applied: controls,
          ...(typeof result === "object" && result !== null ? { responseValues: result } : {}),
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_trigger_control",
    "Fire a Q-SYS Trigger (or momentary pulse) control on a Named Component or top-level Named Control. Respects readOnly guardrails and logs to the audit trail.",
    {
      coreId: coreIdSchema,
      componentName: z
        .string()
        .min(1)
        .optional()
        .describe("Exact Code Name of the Named Component. Omit for a top-level Named Control."),
      controlName: z.string().min(1).describe("Exact Trigger or Momentary control name."),
      pulseMs: z
        .number()
        .int()
        .min(0)
        .max(5000)
        .default(0)
        .describe(
          "Optional momentary hold duration in ms before releasing to 0 (default 0 for native Q-SYS Trigger controls; use e.g. 100 for momentary boolean buttons)."
        ),
      returnValues: z
        .boolean()
        .default(false)
        .describe("For Named Component controls only, request authoritative post-write control state via ResponseValues (rejected for top-level Named Controls)."),
    },
    async ({ coreId, componentName, controlName, pulseMs, returnValues }) => {
      try {
        if (returnValues && !componentName) {
          throw new Error(
            "returnValues is only supported for Named Component controls (provide componentName)."
          );
        }

        const core = manager.resolveCore(coreId);
        const target = componentName ? `${componentName}.${controlName}` : controlName;
        manager.assertWritable(core, target, 1);

        const triggerResult = componentName
          ? await core.client.triggerComponentControl(componentName, controlName, {
              pulseMs,
              responseValues: returnValues,
            })
          : await core.client.triggerNamedControl(controlName, { pulseMs });

        manager.recordAudit({
          coreId: core.config.id,
          action: "trigger_control",
          target,
          newValue: {
            triggered: true,
            pulseMs,
            released: triggerResult.released,
            ...(triggerResult.releaseError ? { releaseError: triggerResult.releaseError } : {}),
          },
        });

        const payload = {
          coreId: core.config.id,
          triggered: true,
          released: triggerResult.released,
          ...(triggerResult.releaseError ? { releaseError: triggerResult.releaseError } : {}),
          target,
          componentName,
          controlName,
          pulseMs,
          result: triggerResult.releaseResult ?? triggerResult.pressResult,
        };

        if (!triggerResult.released) {
          return {
            isError: true,
            content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
          };
        }

        return jsonResult(payload);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_load_snapshot",
    "Recall a saved Snapshot bank on the Q-SYS Core, optionally ramped over seconds.",
    {
      coreId: coreIdSchema,
      name: z.string().describe("Snapshot Controller name."),
      bank: z.number().int().min(1).describe("Snapshot bank number (1-indexed)."),
      ramp: z.number().min(0).optional().describe("Optional ramp time in seconds."),
    },
    async ({ coreId, name, bank, ramp }) => {
      try {
        const core = manager.resolveCore(coreId);
        manager.assertWritable(core, `Snapshot:${name}#${bank}`);
        const ok = await core.client.loadSnapshot(name, bank, ramp);
        manager.recordAudit({
          coreId: core.config.id,
          action: "load_snapshot",
          target: `${name}[${bank}]`,
          newValue: { bank, ramp },
        });
        return jsonResult({ coreId: core.config.id, name, bank, ramp, success: ok });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_save_snapshot",
    "Save current control settings into a Snapshot bank (useful as a safety checkpoint before making remediation changes).",
    {
      coreId: coreIdSchema,
      name: z.string().describe("Snapshot Controller name."),
      bank: z.number().int().min(1).describe("Snapshot bank number (1-indexed)."),
    },
    async ({ coreId, name, bank }) => {
      try {
        const core = manager.resolveCore(coreId);
        manager.assertWritable(core, `Snapshot:${name}#${bank}`);
        const ok = await core.client.saveSnapshot(name, bank);
        manager.recordAudit({
          coreId: core.config.id,
          action: "save_snapshot",
          target: `${name}[${bank}]`,
          newValue: { bank },
        });
        return jsonResult({ coreId: core.config.id, name, bank, success: ok });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_get_audit_log",
    "Retrieve the audit trail of recent control writes and snapshot actions performed through this MCP server (includes previous values for rollback).",
    {
      coreId: coreIdSchema,
      limit: z.number().int().min(1).max(200).default(50),
    },
    async ({ coreId, limit }) => {
      return jsonResult({ entries: manager.getAuditLog(coreId, limit) });
    }
  );

  // --- ChangeGroup Live Watching Tools ---

  server.tool(
    "qsys_change_group_add_controls",
    "Create a ChangeGroup or add Named Controls to an existing ChangeGroup for efficient change polling.",
    {
      coreId: coreIdSchema,
      groupId: z.string().describe("Unique ChangeGroup identifier."),
      controls: z.array(z.string()).min(1).describe("Named Control names to watch."),
    },
    async ({ coreId, groupId, controls }) => {
      try {
        const { config, client } = manager.resolveCore(coreId);
        const result = await client.changeGroupAddControl(groupId, controls);
        return jsonResult({ coreId: config.id, groupId, result });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_change_group_add_component",
    "Add controls from a Named Component to a ChangeGroup for efficient live polling (e.g., meters, fault LEDs, mute buttons).",
    {
      coreId: coreIdSchema,
      groupId: z.string().describe("Unique ChangeGroup identifier."),
      componentName: z.string().describe("Exact Code Name of the Named Component."),
      controls: z.array(z.string()).min(1).describe("Control names within the component to watch."),
    },
    async ({ coreId, groupId, componentName, controls }) => {
      try {
        const { config, client } = manager.resolveCore(coreId);
        const result = await client.changeGroupAddComponentControl(groupId, componentName, controls);
        return jsonResult({ coreId: config.id, groupId, componentName, result });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_change_group_poll",
    "Poll a ChangeGroup to retrieve only the controls that changed since the last poll.",
    {
      coreId: coreIdSchema,
      groupId: z.string().describe("ChangeGroup identifier."),
    },
    async ({ coreId, groupId }) => {
      try {
        const { config, client } = manager.resolveCore(coreId);
        const result = await client.changeGroupPoll(groupId);
        return jsonResult({ coreId: config.id, ...result });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_change_group_clear",
    "Clear all controls from a ChangeGroup without destroying the group.",
    {
      coreId: coreIdSchema,
      groupId: z.string().describe("ChangeGroup identifier."),
    },
    async ({ coreId, groupId }) => {
      try {
        const { config, client } = manager.resolveCore(coreId);
        const ok = await client.changeGroupClear(groupId);
        return jsonResult({ coreId: config.id, groupId, cleared: ok });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_change_group_destroy",
    "Destroy a ChangeGroup and release its server-side resources on the Q-SYS Core.",
    {
      coreId: coreIdSchema,
      groupId: z.string().describe("ChangeGroup identifier."),
    },
    async ({ coreId, groupId }) => {
      try {
        const { config, client } = manager.resolveCore(coreId);
        const ok = await client.changeGroupDestroy(groupId);
        return jsonResult({ coreId: config.id, groupId, destroyed: ok });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // --- Self-Healing, Signal-Path Tracing & Readiness Tools ---

  server.tool(
    "qsys_self_heal",
    "Run automated, safety-guarded self-healing on a Q-SYS Core. Previews safe fixes by default (dryRun=true) or applies and verifies them (dryRun=false): wakes Standby amps, pulses Reconnect on faulted/missing plugins, attenuates clipping inputs, and optionally unmutes channels (refusing if gain exceeds maxGainDbForUnmute). Every change is tagged with a batchId for 1-click rollback via qsys_rollback.",
    {
      coreId: coreIdSchema,
      nameFilter: z.string().optional().describe("Optional substring filter to scope healing to a specific room or subsystem."),
      dryRun: z.boolean().default(true).describe("If true (default), previews planned fixes without modifying the Core. Set false to execute and verify."),
      allowWakeStandby: z.boolean().default(true).describe("Wake amplifiers/devices in Standby mode."),
      allowPluginReconnect: z.boolean().default(true).describe("Pulse Reconnect/Reset triggers on Fault/Missing/Compromised plugins."),
      allowClipAttenuation: z.boolean().default(true).describe("Automatically attenuate gain on clipping input/DSP stages."),
      clipAttenuationDb: z.number().min(1).max(24).default(6).describe("dB reduction applied when attenuating a clipping stage (default 6 dB)."),
      allowUnmute: z.boolean().default(false).describe("Allow unmuting muted channels (default false for safety)."),
      maxGainDbForUnmute: z.number().default(0).describe("Safety cap: refuse to unmute any stage whose gain exceeds this dB value (default 0 dB)."),
      verifyDelayMs: z.number().int().min(0).max(10000).default(250).describe("Milliseconds to wait after applying fixes before re-verifying health."),
    },
    async (args) => {
      try {
        const report = await runSelfHeal(manager, args);
        return jsonResult(report);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_rollback",
    "Safely roll back previous control or component writes recorded in the audit log — by batchId (e.g. an entire qsys_self_heal run), specific auditId, or the last N writes. Only the newest 200 audit entries are retained in memory and reloaded on restart.",
    {
      coreId: coreIdSchema,
      batchId: z.string().optional().describe("Roll back all writes from a specific self-heal batchId."),
      auditId: z.string().optional().describe("Roll back a single audit entry by its auditId."),
      count: z.number().int().min(1).max(50).default(1).describe("Number of most recent reversible writes to undo (used when batchId and auditId are omitted)."),
    },
    async ({ coreId, batchId, auditId, count }) => {
      try {
        const result = await manager.rollback({ coreId, batchId, auditId, count });
        return jsonResult(result);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_trace_signal_path",
    "Trace audio signal flow across ordered stages (or auto-discovered audio components) using live ChangeGroup meter sampling, gain, mute, standby, and status checks to pinpoint exactly where audio stops.",
    {
      coreId: coreIdSchema,
      stages: z
        .array(z.string())
        .optional()
        .describe("Optional ordered list of component Code Names representing the audio chain (e.g. ['Mic_Preamp', 'Main_Gain', 'Amp_CXQ_4K4']). If omitted, auto-discovers audio components."),
      nameFilter: z.string().optional().describe("Optional substring filter when auto-discovering stages."),
      sampleMs: z.number().int().min(50).max(5000).default(300).describe("Meter sampling window in milliseconds (default 300ms)."),
      silenceThresholdDb: z.number().default(-60).describe("dB threshold below which a metered stage is considered silent (default -60 dB)."),
    },
    async ({ coreId, stages, nameFilter, sampleMs, silenceThresholdDb }) => {
      try {
        const { config, client } = manager.resolveCore(coreId);
        const report = await traceSignalPath(client, config.id, {
          stages,
          nameFilter,
          sampleMs,
          silenceThresholdDb,
        });
        return jsonResult(report);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_room_readiness_check",
    "Run a pre-meeting or daily room readiness sweep across a Core or room subset. Optionally recalls a known-good 'Ready' snapshot and/or runs self-healing before returning a READY / DEGRADED / NOT_READY verdict.",
    {
      coreId: coreIdSchema,
      nameFilter: z.string().optional().describe("Optional substring filter to scope readiness to a specific room."),
      autoHeal: z.boolean().default(false).describe("If true, automatically runs qsys_self_heal (dryRun=false) during the readiness check."),
      allowUnmute: z.boolean().default(false).describe("Passed to self-healing if autoHeal is true."),
      readySnapshotName: z.string().optional().describe("Optional Snapshot Controller name to recall before checking readiness."),
      readySnapshotBank: z.number().int().min(1).optional().describe("Optional 1-indexed Snapshot bank number to recall."),
    },
    async (args) => {
      try {
        const report = await runRoomReadinessCheck(manager, args);
        return jsonResult(report);
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}
