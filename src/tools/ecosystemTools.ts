import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CoreManager } from "../qrc/manager.js";
import { RoomRegistry } from "../rooms/roomRegistry.js";
import {
  paCancelPage,
  paGetZones,
  paStopPage,
  paSubmitPage,
  paZoneStatusConfigure,
} from "../qrc/parapi.js";
import { AlertWebhookManager } from "../alerts/webhookMonitor.js";
import { auditQsysDesignFile, auditQsysDesignXml } from "../diagnostics/designAuditor.js";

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

export function registerEcosystemTools(
  server: McpServer,
  manager: CoreManager,
  rooms: RoomRegistry,
  alerts: AlertWebhookManager
): void {
  // --- Room & Zone Aliasing Tools ---

  server.tool(
    "qsys_list_rooms",
    "List all configured friendly room/zone aliases and their mapped Q-SYS Core components.",
    {},
    async () => jsonResult({ rooms: rooms.list() })
  );

  server.tool(
    "qsys_configure_room",
    "Create, update, or remove a friendly room/zone alias mapping (e.g. 'Boardroom' -> volume, mute, display power, source, snapshot).",
    {
      action: z.enum(["upsert", "remove"]).default("upsert"),
      name: z.string().describe("Primary friendly room name (e.g. 'Boardroom', 'Patio')."),
      aliases: z.array(z.string()).optional().describe("Alternative names users may say."),
      coreId: z.string().optional(),
      volumeComponent: z.string().optional(),
      volumeControl: z.string().optional(),
      muteComponent: z.string().optional(),
      muteControl: z.string().optional(),
      powerComponent: z.string().optional(),
      powerControl: z.string().optional(),
      sourceComponent: z.string().optional(),
      sourceControl: z.string().optional(),
      snapshotController: z.string().optional(),
      readySnapshotBank: z.number().int().min(1).optional(),
      monitoredComponents: z.array(z.string()).optional(),
    },
    async ({ action, ...room }) => {
      try {
        if (action === "remove") {
          return jsonResult({ removed: rooms.remove(room.name), name: room.name });
        }
        return jsonResult({ saved: rooms.upsert(room) });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_control_room",
    "Control a room by its friendly name or alias (volume dB, mute, display power, input source, or recall Ready snapshot) without needing to remember raw Designer Code Names.",
    {
      room: z.string().describe("Friendly room name or alias (e.g. 'Boardroom', 'Conference Room A')."),
      volumeDb: z.number().optional().describe("Target volume/gain in dB."),
      mute: z.boolean().optional().describe("True to mute, false to unmute."),
      power: z.boolean().optional().describe("True to power on, false to power off."),
      source: z.union([z.string(), z.number()]).optional().describe("Target input source value."),
      recallReadySnapshot: z.boolean().optional().describe("If true, recalls the room's configured readySnapshotBank."),
      ramp: z.number().min(0).optional().describe("Optional ramp duration in seconds."),
    },
    async (args) => {
      try {
        const result = await rooms.controlRoom(manager, args);
        return jsonResult(result);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // --- PARAPI (PA / Paging Remote API) Tools ---

  server.tool(
    "qsys_pa_get_zones",
    "Retrieve configured PA Router zones, tags, and priorities via Q-SYS PARAPI (PA.GetZones).",
    { coreId: coreIdSchema },
    async ({ coreId }) => {
      try {
        const { config, client } = manager.resolveCore(coreId);
        const zones = await paGetZones(client);
        return jsonResult({ coreId: config.id, zones });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_pa_submit_page",
    "Submit a PA message playback or live page to Q-SYS PA Router zones/tags via PARAPI (PA.PageSubmit). Respects Core readOnly guardrails.",
    {
      coreId: coreIdSchema,
      mode: z.enum(["message", "live"]).default("message"),
      zones: z.array(z.number().int().min(1)).optional().describe("1-indexed PA zone numbers."),
      zoneTags: z.array(z.string()).optional().describe("PA zone tag names."),
      priority: z.number().int().min(1).default(3).describe("Page priority level."),
      originator: z.string().default("q-sys-mcp"),
      description: z.string().optional(),
      preamble: z.string().optional().describe("Optional chime/preamble audio file path on Core."),
      message: z.string().optional().describe("Audio file path under /media/Messages for mode='message'."),
      start: z.boolean().default(true),
      maxPageTime: z.number().int().min(1).optional(),
    },
    async ({ coreId, ...opts }) => {
      try {
        const core = manager.resolveCore(coreId);
        manager.assertWritable(core, "PA.PageSubmit");
        const result = await paSubmitPage(core.client, opts);
        return jsonResult({ coreId: core.config.id, ...result });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_pa_control_page",
    "Stop or cancel an active PA page by PageID, or enable/disable PA.ZoneStatus notifications.",
    {
      coreId: coreIdSchema,
      action: z.enum(["stop", "cancel", "zone_status_on", "zone_status_off"]),
      pageId: z.number().int().optional().describe("PageID returned by qsys_pa_submit_page (required for stop/cancel)."),
    },
    async ({ coreId, action, pageId }) => {
      try {
        const core = manager.resolveCore(coreId);
        if (action === "stop" || action === "cancel") {
          if (pageId === undefined) throw new Error("pageId is required for stop/cancel.");
          manager.assertWritable(core, `PA.${action}`);
          const res =
            action === "stop"
              ? await paStopPage(core.client, pageId)
              : await paCancelPage(core.client, pageId);
          return jsonResult({ coreId: core.config.id, action, pageId, result: res });
        }
        const res = await paZoneStatusConfigure(core.client, action === "zone_status_on");
        return jsonResult({ coreId: core.config.id, action, result: res });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // --- Proactive Fault Alerting Webhook Bridge ---

  server.tool(
    "qsys_configure_alert_webhook",
    "Register or remove a proactive fault/recovery webhook (Home Assistant, Slack, Discord, ServiceNow, PagerDuty) that fires automatically when unsolicited QRC EngineStatus transitions to Fault/Missing or recovers to OK.",
    {
      action: z.enum(["add", "remove", "list"]).default("add"),
      id: z.string().optional().describe("Unique webhook ID (required for add/remove)."),
      url: z.string().optional().describe("Target HTTP/HTTPS webhook URL (required for add)."),
      coreId: z.string().optional().describe("Optional Core ID to filter alerts (omit for all connected Cores)."),
      headers: z.record(z.string()).optional().describe("Optional HTTP headers (e.g. Authorization: Bearer ...)."),
      cooldownMs: z.number().int().min(0).default(60000).describe("Deduplication cooldown in ms (default 60s)."),
      notifyOnRecovery: z.boolean().default(true).describe("Send recovery webhook when Core returns to OK."),
    },
    async ({ action, id, url, coreId, headers, cooldownMs, notifyOnRecovery }) => {
      try {
        if (action === "list") {
          return jsonResult({ webhooks: alerts.listWebhooks() });
        }
        if (!id) throw new Error("`id` is required for add/remove.");
        if (action === "remove") {
          return jsonResult({ removed: alerts.removeWebhook(id), id });
        }
        if (!url) throw new Error("`url` is required for action='add'.");

        const saved = alerts.addWebhook({ id, url, coreId, headers, cooldownMs, notifyOnRecovery });
        // Attach listener to any currently connected Cores
        for (const c of manager.listCores()) {
          if (!coreId || c.id === coreId) {
            const managed = manager.resolveCore(c.id);
            alerts.attachClient(c.id, managed.client);
          }
        }
        return jsonResult({ saved, attachedToConnectedCores: true });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // --- Offline .qsys Design File Auditor ---

  server.tool(
    "qsys_audit_design_file",
    "Audit an offline Q-SYS design XML file (or pasted XML) to list all components and flag any component missing a Code Name or Script Access = External/All (invisible to QRC).",
    {
      filePath: z.string().optional().describe("Path to an exported Q-SYS XML / .qsys file on disk."),
      xml: z.string().optional().describe("Raw Q-SYS design XML string."),
    },
    async ({ filePath, xml }) => {
      try {
        if (filePath) {
          return jsonResult(auditQsysDesignFile(filePath));
        }
        if (xml) {
          return jsonResult(auditQsysDesignXml(xml));
        }
        throw new Error("Provide either `filePath` or `xml`.");
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}
