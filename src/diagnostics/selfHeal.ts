import crypto from "node:crypto";
import type { QrcClient } from "../qrc/client.js";
import type { CoreManager } from "../qrc/manager.js";
import { QsysStatusCode, type QrcControlInfo } from "../qrc/types.js";
import {
  collectSystemHealth,
  diagnoseSystem,
  type HealthSeverity,
  type SystemHealthReport,
} from "./analyzer.js";

export type HealingActionType =
  | "wake_standby"
  | "reconnect_plugin"
  | "attenuate_clip"
  | "unmute_channel";

export interface PlannedHealingAction {
  type: HealingActionType;
  componentName: string;
  controlName: string;
  currentValue: unknown;
  targetValue: number | string | boolean;
  reason: string;
}

export interface ExecutedHealingAction extends PlannedHealingAction {
  success: boolean;
  auditId?: string;
  error?: string;
}

export interface SelfHealOptions {
  coreId?: string;
  nameFilter?: string;
  /** If true (default), previews safe actions without writing to the Core. */
  dryRun?: boolean;
  allowWakeStandby?: boolean;
  allowPluginReconnect?: boolean;
  allowClipAttenuation?: boolean;
  clipAttenuationDb?: number;
  /** Default false — never unmute channels unless explicitly requested. */
  allowUnmute?: boolean;
  /** Safety ceiling: refuse to unmute a component whose gain exceeds this dB value (default 0 dB). */
  maxGainDbForUnmute?: number;
  /** Wait time in ms after applying fixes before re-verifying health (default 250ms). */
  verifyDelayMs?: number;
}

export interface SelfHealReport {
  coreId: string;
  dryRun: boolean;
  batchId?: string;
  beforeHealth: HealthSeverity;
  afterHealth: HealthSeverity;
  plannedActions: PlannedHealingAction[];
  executedActions: ExecutedHealingAction[];
  blockedBySafety: Array<{ componentName: string; controlName: string; reason: string }>;
  resolvedIssues: string[];
  remainingIssues: Array<{ component: string; severity: string; summary: string }>;
}

export interface SignalPathStage {
  componentName: string;
  componentType: string;
  statusCode: number;
  statusString: string;
  muted: boolean | null;
  standby: boolean | null;
  clipping: boolean | null;
  gainDb: number | null;
  meterDb: number | null;
  state: "passing" | "blocked" | "silent" | "faulted";
  notes: string[];
}

export interface SignalPathTraceReport {
  coreId: string;
  timestamp: string;
  sampleMs: number;
  silenceThresholdDb: number;
  stages: SignalPathStage[];
  bottleneck: {
    componentName: string;
    reason: string;
  } | null;
}

export interface RoomReadinessOptions {
  coreId?: string;
  nameFilter?: string;
  autoHeal?: boolean;
  allowUnmute?: boolean;
  readySnapshotName?: string;
  readySnapshotBank?: number;
}

export interface RoomReadinessReport {
  coreId: string;
  timestamp: string;
  scope: string;
  verdict: "READY" | "DEGRADED" | "NOT_READY";
  checks: Array<{
    name: string;
    passed: boolean;
    detail: string;
  }>;
  healingReport?: SelfHealReport;
  snapshotRecalled?: { name: string; bank: number; success: boolean };
  remainingIssues: Array<{ component: string; severity: string; summary: string }>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findMatchingControl(
  controls: QrcControlInfo[],
  pattern: RegExp
): QrcControlInfo | undefined {
  return controls.find((c) => pattern.test(c.Name));
}

function summarizeIssues(health: SystemHealthReport): Map<string, string> {
  const map = new Map<string, string>();
  for (const comp of health.components) {
    if (comp.statusCode !== QsysStatusCode.OK) {
      map.set(`${comp.name}:status`, `${comp.name} status=${comp.statusLabel} (${comp.statusString})`);
    }
    for (const alert of comp.alerts) {
      map.set(`${comp.name}:${alert.control}`, `${comp.name}.${alert.control}: ${alert.reason}`);
    }
  }
  return map;
}

/**
 * Automated, safety-guarded self-healing workflow for a Q-SYS Core.
 */
export async function runSelfHeal(
  manager: CoreManager,
  options: SelfHealOptions = {}
): Promise<SelfHealReport> {
  const core = manager.resolveCore(options.coreId);
  const dryRun = options.dryRun ?? true;
  const allowWakeStandby = options.allowWakeStandby ?? true;
  const allowPluginReconnect = options.allowPluginReconnect ?? true;
  const allowClipAttenuation = options.allowClipAttenuation ?? true;
  const clipAttenuationDb = Math.abs(options.clipAttenuationDb ?? 6);
  const allowUnmute = options.allowUnmute ?? false;
  const maxGainDbForUnmute = options.maxGainDbForUnmute ?? 0;
  const verifyDelayMs = options.verifyDelayMs ?? 250;

  const beforeReport = await collectSystemHealth(core.client, { nameFilter: options.nameFilter });
  const beforeIssues = summarizeIssues(beforeReport);

  const plannedActions: PlannedHealingAction[] = [];
  const blockedBySafety: SelfHealReport["blockedBySafety"] = [];

  for (const comp of beforeReport.components) {
    const needsInspection = comp.statusCode !== QsysStatusCode.OK || comp.alerts.length > 0;
    if (!needsInspection) continue;

    let controls: QrcControlInfo[] = [];
    try {
      const res = await core.client.getComponentControls(comp.name);
      controls = res.Controls ?? [];
    } catch {
      continue;
    }

    // 1. Plugin / device reconnect trigger when Fault / Missing / Compromised
    if (
      allowPluginReconnect &&
      (comp.statusCode === QsysStatusCode.Fault ||
        comp.statusCode === QsysStatusCode.Missing ||
        comp.statusCode === QsysStatusCode.Compromised)
    ) {
      const reconnectCtrl = findMatchingControl(
        controls,
        /^(reconnect|connect|reset|reinit)$/i
      );
      if (reconnectCtrl) {
        plannedActions.push({
          type: "reconnect_plugin",
          componentName: comp.name,
          controlName: reconnectCtrl.Name,
          currentValue: reconnectCtrl.Value ?? 0,
          targetValue: 1,
          reason: `Component is ${comp.statusLabel} (${comp.statusString}); pulse "${reconnectCtrl.Name}" to re-establish connection.`,
        });
      }
    }

    // 2. Wake amplifier / device from Standby
    if (allowWakeStandby) {
      for (const ctrl of controls) {
        if (
          /(^|[._-])standby$/i.test(ctrl.Name) &&
          (ctrl.Value === 1 || ctrl.String?.toLowerCase() === "standby" || ctrl.String?.toLowerCase() === "true")
        ) {
          plannedActions.push({
            type: "wake_standby",
            componentName: comp.name,
            controlName: ctrl.Name,
            currentValue: ctrl.Value ?? 1,
            targetValue: 0,
            reason: `Wake "${comp.name}" from Standby mode.`,
          });
        }
      }
    }

    // 3. Attenuate clipping input/gain stage
    if (allowClipAttenuation) {
      const clippingCtrl = controls.find(
        (c) =>
          /(clip|overload)/i.test(c.Name) &&
          (c.Value === 1 || c.String?.toLowerCase() === "true" || c.String?.toLowerCase() === "clip")
      );
      if (clippingCtrl) {
        const gainCtrl = findMatchingControl(controls, /(^|[._-])(gain|trim|level)$/i);
        if (gainCtrl && typeof gainCtrl.Value === "number") {
          const minBound = gainCtrl.ValueMin ?? -60;
          const targetDb = Math.max(minBound, Number((gainCtrl.Value - clipAttenuationDb).toFixed(1)));
          if (targetDb < gainCtrl.Value) {
            plannedActions.push({
              type: "attenuate_clip",
              componentName: comp.name,
              controlName: gainCtrl.Name,
              currentValue: gainCtrl.Value,
              targetValue: targetDb,
              reason: `Clipping detected on "${clippingCtrl.Name}"; back off "${gainCtrl.Name}" from ${gainCtrl.Value} dB to ${targetDb} dB.`,
            });
          }
        }
      }
    }

    // 4. Safe unmute (only when explicitly enabled AND gain is within safe ceiling)
    if (allowUnmute) {
      const gainCtrl = findMatchingControl(controls, /(^|[._-])(gain|level|volume)$/i);
      for (const ctrl of controls) {
        if (
          /(^|[._-])(mute|muted)$/i.test(ctrl.Name) &&
          (ctrl.Value === 1 || ctrl.String?.toLowerCase() === "muted" || ctrl.String?.toLowerCase() === "true")
        ) {
          if (gainCtrl && typeof gainCtrl.Value === "number" && gainCtrl.Value > maxGainDbForUnmute) {
            blockedBySafety.push({
              componentName: comp.name,
              controlName: ctrl.Name,
              reason: `Refused to unmute "${comp.name}.${ctrl.Name}": current gain (${gainCtrl.Value} dB) exceeds maxGainDbForUnmute (${maxGainDbForUnmute} dB). Lower gain first.`,
            });
          } else {
            plannedActions.push({
              type: "unmute_channel",
              componentName: comp.name,
              controlName: ctrl.Name,
              currentValue: ctrl.Value ?? 1,
              targetValue: 0,
              reason: `Unmute "${comp.name}.${ctrl.Name}" (gain is within safe threshold <= ${maxGainDbForUnmute} dB).`,
            });
          }
        }
      }
    }
  }

  if (dryRun || plannedActions.length === 0) {
    const diag = diagnoseSystem(beforeReport, core.client.statusHistory, core.config.id);
    return {
      coreId: core.config.id,
      dryRun,
      beforeHealth: beforeReport.overallHealth,
      afterHealth: beforeReport.overallHealth,
      plannedActions,
      executedActions: [],
      blockedBySafety,
      resolvedIssues: [],
      remainingIssues: diag.findings.map((f) => ({
        component: f.component,
        severity: f.severity,
        summary: f.summary,
      })),
    };
  }

  // Execute planned actions under a single rollback-able batchId
  const batchId = `heal-${crypto.randomBytes(4).toString("hex")}`;
  const executedActions: ExecutedHealingAction[] = [];

  for (const action of plannedActions) {
    try {
      manager.assertWritable(core, `${action.componentName}.${action.controlName}`, action.targetValue);

      let previousValue: unknown;
      try {
        previousValue = await core.client.getComponentValues(action.componentName, [action.controlName]);
      } catch {
        previousValue = {
          Name: action.componentName,
          Controls: [{ Name: action.controlName, Value: action.currentValue }],
        };
      }

      await core.client.setComponentValues(action.componentName, [
        { Name: action.controlName, Value: action.targetValue },
      ]);

      const audit = manager.recordAudit({
        coreId: core.config.id,
        batchId,
        action: "set_component",
        target: action.componentName,
        previousValue,
        newValue: [{ name: action.controlName, value: action.targetValue }],
      });

      executedActions.push({ ...action, success: true, auditId: audit.id });
    } catch (err) {
      executedActions.push({
        ...action,
        success: false,
        error: (err as Error).message,
      });
    }
  }

  if (verifyDelayMs > 0) {
    await sleep(verifyDelayMs);
  }

  const afterReport = await collectSystemHealth(core.client, { nameFilter: options.nameFilter });
  const afterIssues = summarizeIssues(afterReport);
  const afterDiag = diagnoseSystem(afterReport, core.client.statusHistory, core.config.id);

  const resolvedIssues: string[] = [];
  for (const [key, desc] of beforeIssues.entries()) {
    if (!afterIssues.has(key)) {
      resolvedIssues.push(desc);
    }
  }

  return {
    coreId: core.config.id,
    dryRun: false,
    batchId,
    beforeHealth: beforeReport.overallHealth,
    afterHealth: afterReport.overallHealth,
    plannedActions,
    executedActions,
    blockedBySafety,
    resolvedIssues,
    remainingIssues: afterDiag.findings.map((f) => ({
      component: f.component,
      severity: f.severity,
      summary: f.summary,
    })),
  };
}

/**
 * Samples meters, gain, mute, standby, and status across an ordered list of audio stages
 * (or auto-discovered audio components) to pinpoint where audio stops flowing.
 */
export async function traceSignalPath(
  client: QrcClient,
  coreId: string,
  options: {
    stages?: string[];
    nameFilter?: string;
    sampleMs?: number;
    silenceThresholdDb?: number;
  } = {}
): Promise<SignalPathTraceReport> {
  const sampleMs = Math.max(50, Math.min(options.sampleMs ?? 300, 5000));
  const silenceThresholdDb = options.silenceThresholdDb ?? -60;

  const allComponents = await client.getComponents();
  const compMap = new Map(allComponents.map((c) => [c.Name, c]));

  let targetNames: string[];
  if (options.stages && options.stages.length > 0) {
    targetNames = options.stages;
  } else {
    const audioPattern = /(mic|preamp|input|gain|mixer|automix|matrix|router|dsp|amp|output|speaker|zone)/i;
    targetNames = allComponents
      .filter((c) => {
        const matchesFilter =
          !options.nameFilter ||
          c.Name.toLowerCase().includes(options.nameFilter.toLowerCase());
        return matchesFilter && (audioPattern.test(c.Name) || audioPattern.test(c.Type));
      })
      .map((c) => c.Name);
  }

  const groupId = `trace-${crypto.randomBytes(4).toString("hex")}`;
  const stageControls = new Map<string, QrcControlInfo[]>();
  const peakMeters = new Map<string, number>();

  try {
    for (const name of targetNames) {
      try {
        const res = await client.getComponentControls(name);
        const ctrls = res.Controls ?? [];
        stageControls.set(name, ctrls);

        const meterCtrls = ctrls
          .filter((c) => /(meter|rms|peak|level|signal)/i.test(c.Name) && !/gain|trim/i.test(c.Name))
          .map((c) => c.Name);

        if (meterCtrls.length > 0) {
          await client.changeGroupAddComponentControl(groupId, name, meterCtrls);
        }
      } catch {
        stageControls.set(name, []);
      }
    }

    // Poll twice across sampleMs to capture peak meter activity
    const collectMeters = async () => {
      try {
        const poll = await client.changeGroupPoll(groupId);
        for (const ch of poll.Changes ?? []) {
          if (ch.Component && typeof ch.Value === "number") {
            const prev = peakMeters.get(ch.Component);
            if (prev === undefined || ch.Value > prev) {
              peakMeters.set(ch.Component, ch.Value);
            }
          }
        }
      } catch {
        // Group may have no meter controls registered
      }
    };

    await collectMeters();
    await sleep(sampleMs);
    await collectMeters();
  } finally {
    await client.changeGroupDestroy(groupId).catch(() => {});
  }

  const stages: SignalPathStage[] = [];
  let bottleneck: SignalPathTraceReport["bottleneck"] = null;
  let sawSignalUpstream = false;

  for (const name of targetNames) {
    const info = compMap.get(name);
    const ctrls = stageControls.get(name) ?? [];
    const statusCtrl = findMatchingControl(ctrls, /(^|[._-])status$/i);
    const muteCtrl = findMatchingControl(ctrls, /(^|[._-])(mute|muted)$/i);
    const standbyCtrl = findMatchingControl(ctrls, /(^|[._-])standby$/i);
    const clipCtrl = findMatchingControl(ctrls, /(clip|overload)/i);
    const gainCtrl = findMatchingControl(ctrls, /(^|[._-])(gain|trim|volume)$/i);
    const meterCtrl = ctrls.find(
      (c) => /(meter|rms|peak|signal)/i.test(c.Name) && typeof c.Value === "number"
    );

    const statusCode = typeof statusCtrl?.Value === "number" ? Math.round(statusCtrl.Value) : QsysStatusCode.OK;
    const statusString = statusCtrl?.String ?? "OK";
    const muted = muteCtrl ? muteCtrl.Value === 1 || muteCtrl.String?.toLowerCase() === "muted" : null;
    const standby = standbyCtrl ? standbyCtrl.Value === 1 || standbyCtrl.String?.toLowerCase() === "standby" : null;
    const clipping = clipCtrl ? clipCtrl.Value === 1 || clipCtrl.String?.toLowerCase() === "true" : null;
    const gainDb = typeof gainCtrl?.Value === "number" ? gainCtrl.Value : null;
    const meterDb = peakMeters.get(name) ?? (typeof meterCtrl?.Value === "number" ? meterCtrl.Value : null);

    const notes: string[] = [];
    let state: SignalPathStage["state"] = "silent";

    if (statusCode !== QsysStatusCode.OK) {
      state = "faulted";
      notes.push(`Component status is ${statusString} (code ${statusCode})`);
    } else if (standby === true) {
      state = "blocked";
      notes.push("Component is in Standby mode");
    } else if (muted === true) {
      state = "blocked";
      notes.push(`Channel is muted (${muteCtrl?.Name})`);
    } else if (gainDb !== null && gainDb <= -80) {
      state = "blocked";
      notes.push(`Gain is effectively off (${gainDb} dB)`);
    } else if (meterDb !== null && meterDb > silenceThresholdDb) {
      state = "passing";
      sawSignalUpstream = true;
      notes.push(`Active signal detected (${meterDb} dB)`);
    } else {
      state = "silent";
      if (meterDb !== null) {
        notes.push(`Meter below threshold (${meterDb} dB <= ${silenceThresholdDb} dB)`);
      } else {
        notes.push("No meter control exposed on this component");
      }
    }

    if (clipping === true) {
      notes.push("Audio clipping detected");
    }

    if (!bottleneck) {
      if (state === "faulted" || state === "blocked") {
        bottleneck = {
          componentName: name,
          reason: notes.join("; "),
        };
      } else if (sawSignalUpstream && state === "silent" && meterDb !== null) {
        bottleneck = {
          componentName: name,
          reason: `Signal was present upstream but dropped to ${meterDb} dB at "${name}"`,
        };
      }
    }

    stages.push({
      componentName: name,
      componentType: info?.Type ?? "unknown",
      statusCode,
      statusString,
      muted,
      standby,
      clipping,
      gainDb,
      meterDb,
      state,
      notes,
    });
  }

  return {
    coreId,
    timestamp: new Date().toISOString(),
    sampleMs,
    silenceThresholdDb,
    stages,
    bottleneck,
  };
}

/**
 * Pre-meeting / daily room readiness sweep with optional self-healing and snapshot recall.
 */
export async function runRoomReadinessCheck(
  manager: CoreManager,
  options: RoomReadinessOptions = {}
): Promise<RoomReadinessReport> {
  const core = manager.resolveCore(options.coreId);
  let snapshotRecalled: RoomReadinessReport["snapshotRecalled"];
  let healingReport: SelfHealReport | undefined;

  if (options.readySnapshotName && options.readySnapshotBank !== undefined) {
    manager.assertWritable(core, `Snapshot:${options.readySnapshotName}#${options.readySnapshotBank}`);
    const ok = await core.client.loadSnapshot(options.readySnapshotName, options.readySnapshotBank);
    manager.recordAudit({
      coreId: core.config.id,
      action: "load_snapshot",
      target: `${options.readySnapshotName}[${options.readySnapshotBank}]`,
      newValue: { bank: options.readySnapshotBank },
    });
    snapshotRecalled = {
      name: options.readySnapshotName,
      bank: options.readySnapshotBank,
      success: ok,
    };
  }

  if (options.autoHeal) {
    healingReport = await runSelfHeal(manager, {
      coreId: core.config.id,
      nameFilter: options.nameFilter,
      dryRun: false,
      allowUnmute: options.allowUnmute ?? false,
    });
  }

  const health = await collectSystemHealth(core.client, { nameFilter: options.nameFilter });
  const diag = diagnoseSystem(health, core.client.statusHistory, core.config.id);

  const checks: RoomReadinessReport["checks"] = [
    {
      name: "Core Engine Active & OK",
      passed: health.core.state === "Active" && health.core.statusCode === QsysStatusCode.OK,
      detail: `State=${health.core.state}, Status=${health.core.statusLabel} (${health.core.statusString})`,
    },
    {
      name: "All Peripherals Online",
      passed: health.summary.missingOrNotPresent === 0 && health.summary.fault === 0,
      detail: `${health.summary.healthy}/${health.summary.totalComponents} healthy, ${health.summary.fault} fault, ${health.summary.missingOrNotPresent} missing`,
    },
    {
      name: "No Standby / Clipping / Thermal Alerts",
      passed: health.summary.componentsWithAlerts === 0,
      detail:
        health.summary.componentsWithAlerts === 0
          ? "No active component alerts"
          : `${health.summary.componentsWithAlerts} component(s) have active alerts`,
    },
  ];

  let verdict: RoomReadinessReport["verdict"] = "READY";
  if (health.overallHealth === "critical") {
    verdict = "NOT_READY";
  } else if (health.overallHealth === "degraded") {
    verdict = "DEGRADED";
  }

  return {
    coreId: core.config.id,
    timestamp: new Date().toISOString(),
    scope: options.nameFilter ?? "entire-core",
    verdict,
    checks,
    healingReport,
    snapshotRecalled,
    remainingIssues: diag.findings.map((f) => ({
      component: f.component,
      severity: f.severity,
      summary: f.summary,
    })),
  };
}
