import type { QrcClient } from "../qrc/client.js";
import {
  QSYS_STATUS_LABELS,
  QsysStatusCode,
  type QrcComponentInfo,
  type QrcControlInfo,
  type QrcEngineStatus,
  type StatusHistoryEntry,
} from "../qrc/types.js";

export type HealthSeverity = "healthy" | "degraded" | "critical";

export interface ComponentHealthSummary {
  name: string;
  type: string;
  statusCode: number;
  statusLabel: string;
  statusString: string;
  alerts: Array<{
    control: string;
    value?: number;
    string?: string;
    reason: string;
  }>;
  controlCount: number;
}

export interface SystemHealthReport {
  timestamp: string;
  core: {
    host: string;
    port: number;
    platform: string;
    designName: string;
    state: string;
    isRedundant: boolean;
    isEmulator: boolean;
    statusCode: number;
    statusLabel: string;
    statusString: string;
  };
  overallHealth: HealthSeverity;
  summary: {
    totalComponents: number;
    healthy: number;
    compromised: number;
    fault: number;
    missingOrNotPresent: number;
    initializing: number;
    componentsWithAlerts: number;
  };
  components: ComponentHealthSummary[];
}

export interface DiagnosticFinding {
  id: string;
  severity: "critical" | "warning" | "info";
  component: string;
  componentType: string;
  category:
    | "core_engine"
    | "offline_missing"
    | "hardware_fault"
    | "audio_signal"
    | "thermal_power"
    | "network_plugin"
    | "initializing";
  summary: string;
  evidence: Record<string, unknown>;
  probableCauses: string[];
  recommendedActions: Array<{
    description: string;
    tool?: string;
    suggestedArgs?: Record<string, unknown>;
    requiresPhysicalOrDesignerCheck?: boolean;
  }>;
}

export interface SystemDiagnosisReport {
  timestamp: string;
  overallHealth: HealthSeverity;
  findingCount: {
    critical: number;
    warning: number;
    info: number;
  };
  findings: DiagnosticFinding[];
  recentEngineStatusChanges: StatusHistoryEntry[];
  notes: string[];
}

function isStatusControl(ctrl: QrcControlInfo): boolean {
  if (ctrl.Type && ctrl.Type.toLowerCase() === "status") return true;
  return /(^|[._\s-])status$/i.test(ctrl.Name);
}

function classifyControlAlert(ctrl: QrcControlInfo): string | null {
  const name = ctrl.Name.toLowerCase();
  const str = (ctrl.String ?? "").toLowerCase();
  const val = ctrl.Value;

  if (/(clip|overload|peak\.limit)/.test(name) && (val === 1 || str === "true" || str === "clip")) {
    return "Audio signal clipping / overload detected";
  }
  if (/(protect|overtemp|thermal|overcurrent|short)/.test(name) && (val === 1 || str === "true" || str === "fault")) {
    return "Hardware protection / thermal fault active";
  }
  if (/(temp|temperature)/.test(name) && typeof val === "number" && val >= 75) {
    return `Elevated temperature (${val}°C)`;
  }
  if (/(^|[._-])standby$/.test(name) && (val === 1 || str === "true" || str === "standby")) {
    return "Device is in Standby mode";
  }
  if (/(^|[._-])(mute|muted)$/.test(name) && (val === 1 || str === "true" || str === "muted")) {
    return "Channel or output is muted";
  }
  if (/(connected|online)/.test(name) && (val === 0 || str === "false" || str === "disconnected" || str === "offline")) {
    return "Device/control reports disconnected or offline";
  }
  if (/(fault|error)/.test(name) && (val === 1 || (str !== "" && str !== "ok" && str !== "none" && str !== "false" && str !== "0"))) {
    return `Fault/error indicator active (${ctrl.String ?? ctrl.Value})`;
  }
  return null;
}

function mapStatusCode(code: number | undefined): { code: number; label: string } {
  if (code === undefined || Number.isNaN(code)) {
    return { code: QsysStatusCode.OK, label: QSYS_STATUS_LABELS[QsysStatusCode.OK]! };
  }
  const rounded = Math.round(code);
  return {
    code: rounded,
    label: QSYS_STATUS_LABELS[rounded] ?? `Code ${rounded}`,
  };
}

function inspectComponentControls(
  component: QrcComponentInfo,
  controls: QrcControlInfo[]
): ComponentHealthSummary {
  let worstCode: number = QsysStatusCode.OK;
  let statusString = "OK";
  const alerts: ComponentHealthSummary["alerts"] = [];

  for (const ctrl of controls) {
    if (isStatusControl(ctrl)) {
      const code = typeof ctrl.Value === "number" ? Math.round(ctrl.Value) : QsysStatusCode.OK;
      if (code !== QsysStatusCode.OK && code > worstCode) {
        worstCode = code;
        statusString = ctrl.String || QSYS_STATUS_LABELS[code] || `Code ${code}`;
      } else if (code === QsysStatusCode.OK && statusString === "OK" && ctrl.String) {
        statusString = ctrl.String;
      }
      continue;
    }

    const alertReason = classifyControlAlert(ctrl);
    if (alertReason) {
      alerts.push({
        control: ctrl.Name,
        value: ctrl.Value,
        string: ctrl.String,
        reason: alertReason,
      });
    }
  }

  const mapped = mapStatusCode(worstCode);
  return {
    name: component.Name,
    type: component.Type,
    statusCode: mapped.code,
    statusLabel: mapped.label,
    statusString,
    alerts,
    controlCount: controls.length,
  };
}

/**
 * Scans the Core engine and all externally accessible Named Components to build a health snapshot.
 */
export async function collectSystemHealth(
  client: QrcClient,
  options?: { nameFilter?: string; maxConcurrency?: number }
): Promise<SystemHealthReport> {
  const engineStatus: QrcEngineStatus = await client.getStatus();
  let components = await client.getComponents();

  if (options?.nameFilter) {
    const needle = options.nameFilter.toLowerCase();
    components = components.filter(
      (c) => c.Name.toLowerCase().includes(needle) || c.Type.toLowerCase().includes(needle)
    );
  }

  const concurrency = Math.max(1, Math.min(options?.maxConcurrency ?? 8, 20));
  const summaries: ComponentHealthSummary[] = [];

  for (let i = 0; i < components.length; i += concurrency) {
    const batch = components.slice(i, i + concurrency);
    const results = await Promise.all(
      batch.map(async (comp) => {
        try {
          const res = await client.getComponentControls(comp.Name);
          return inspectComponentControls(comp, res.Controls ?? []);
        } catch (err) {
          return {
            name: comp.Name,
            type: comp.Type,
            statusCode: QsysStatusCode.Compromised,
            statusLabel: "Compromised",
            statusString: `Failed to read controls: ${(err as Error).message}`,
            alerts: [
              {
                control: "_rpc",
                reason: `Component.GetControls failed: ${(err as Error).message}`,
              },
            ],
            controlCount: 0,
          } satisfies ComponentHealthSummary;
        }
      })
    );
    summaries.push(...results);
  }

  const counts = {
    totalComponents: summaries.length,
    healthy: 0,
    compromised: 0,
    fault: 0,
    missingOrNotPresent: 0,
    initializing: 0,
    componentsWithAlerts: 0,
  };

  for (const s of summaries) {
    if (s.alerts.length > 0) counts.componentsWithAlerts++;
    switch (s.statusCode) {
      case QsysStatusCode.OK:
        counts.healthy++;
        break;
      case QsysStatusCode.Compromised:
        counts.compromised++;
        break;
      case QsysStatusCode.Fault:
        counts.fault++;
        break;
      case QsysStatusCode.Missing:
      case QsysStatusCode.NotPresent:
        counts.missingOrNotPresent++;
        break;
      case QsysStatusCode.Initializing:
        counts.initializing++;
        break;
      default:
        counts.compromised++;
    }
  }

  const coreMapped = mapStatusCode(engineStatus.Status?.Code);

  let overallHealth: HealthSeverity = "healthy";
  if (
    coreMapped.code === QsysStatusCode.Fault ||
    coreMapped.code === QsysStatusCode.Missing ||
    counts.fault > 0 ||
    counts.missingOrNotPresent > 0
  ) {
    overallHealth = "critical";
  } else if (
    coreMapped.code !== QsysStatusCode.OK ||
    counts.compromised > 0 ||
    counts.initializing > 0 ||
    counts.componentsWithAlerts > 0
  ) {
    overallHealth = "degraded";
  }

  return {
    timestamp: new Date().toISOString(),
    core: {
      host: client.host,
      port: client.port,
      platform: engineStatus.Platform,
      designName: engineStatus.DesignName,
      state: engineStatus.State,
      isRedundant: engineStatus.IsRedundant,
      isEmulator: engineStatus.IsEmulator,
      statusCode: coreMapped.code,
      statusLabel: coreMapped.label,
      statusString: engineStatus.Status?.String ?? coreMapped.label,
    },
    overallHealth,
    summary: counts,
    components: summaries,
  };
}

/**
 * Runs Q-SYS diagnostic heuristics against a SystemHealthReport to produce actionable findings.
 */
export function diagnoseSystem(
  health: SystemHealthReport,
  statusHistory: StatusHistoryEntry[] = [],
  coreId?: string
): SystemDiagnosisReport {
  const findings: DiagnosticFinding[] = [];
  let findingSeq = 1;
  const nextId = () => `QSYS-DIAG-${String(findingSeq++).padStart(3, "0")}`;

  // 1. Core engine level checks
  if (health.core.statusCode !== QsysStatusCode.OK) {
    findings.push({
      id: nextId(),
      severity:
        health.core.statusCode === QsysStatusCode.Fault ||
        health.core.statusCode === QsysStatusCode.Missing
          ? "critical"
          : "warning",
      component: "Core Engine",
      componentType: health.core.platform,
      category: "core_engine",
      summary: `Core "${health.core.designName}" reports ${health.core.statusLabel}: ${health.core.statusString}`,
      evidence: {
        platform: health.core.platform,
        state: health.core.state,
        statusCode: health.core.statusCode,
        statusString: health.core.statusString,
      },
      probableCauses: [
        "One or more inventory peripherals are Missing or Faulted (Core status rolls up peripheral status)",
        "PTP/Q-LAN clock sync or network interface issue on LAN A/B",
        "Design or firmware mismatch with connected peripherals",
      ],
      recommendedActions: [
        {
          description: "Inspect the component-level findings below to isolate which peripheral is rolling up the Core fault.",
        },
        {
          description: "If Core is in Standby unexpectedly, verify primary Core power/network and redundancy failover state.",
          requiresPhysicalOrDesignerCheck: true,
        },
      ],
    });
  }

  if (health.core.state === "Standby") {
    findings.push({
      id: nextId(),
      severity: "info",
      component: "Core Engine",
      componentType: health.core.platform,
      category: "core_engine",
      summary: "Connected Core is currently in Standby mode (redundant pair).",
      evidence: { state: health.core.state, isRedundant: health.core.isRedundant },
      probableCauses: ["Normal redundant standby operation, or connection is pointed at the backup Core IP."],
      recommendedActions: [
        {
          description: "Connect to the Active primary Core if you intend to make live control changes.",
        },
      ],
    });
  }

  // 2. Per-component status & alert heuristics
  for (const comp of health.components) {
    if (
      comp.statusCode === QsysStatusCode.Missing ||
      comp.statusCode === QsysStatusCode.NotPresent
    ) {
      findings.push({
        id: nextId(),
        severity: "critical",
        component: comp.name,
        componentType: comp.type,
        category: "offline_missing",
        summary: `${comp.name} (${comp.type}) is ${comp.statusLabel}: ${comp.statusString}`,
        evidence: { statusCode: comp.statusCode, statusString: comp.statusString },
        probableCauses: [
          "Peripheral lost network connectivity or PoE/AC power (check switch port PoE++ budget for NV-32-H / amps)",
          "Device name in Q-SYS Designer inventory does not match the peripheral's configured hostname in Peripheral Manager",
          "VLAN / multicast QDP blocked between Core LAN A/B and peripheral",
          "Third-party IP/serial device unreachable on its configured IP/port",
        ],
        recommendedActions: [
          {
            description: `Inspect all controls on "${comp.name}" to see last IP/connection error details.`,
            tool: "qsys_get_component_controls",
            suggestedArgs: { ...(coreId ? { coreId } : {}), componentName: comp.name },
          },
          {
            description: "Verify physical power, PoE switch port status, and QDP discovery on the same VLAN.",
            requiresPhysicalOrDesignerCheck: true,
          },
        ],
      });
    } else if (comp.statusCode === QsysStatusCode.Fault) {
      const isPlugin = /plugin|script|controller/i.test(comp.type);
      findings.push({
        id: nextId(),
        severity: "critical",
        component: comp.name,
        componentType: comp.type,
        category: isPlugin ? "network_plugin" : "hardware_fault",
        summary: `${comp.name} (${comp.type}) is in FAULT: ${comp.statusString}`,
        evidence: {
          statusCode: comp.statusCode,
          statusString: comp.statusString,
          alerts: comp.alerts,
        },
        probableCauses: isPlugin
          ? [
              "Third-party device is powered off, IP changed, or credentials/API token rejected",
              "TCP/UDP/Serial port blocked or unresponsive",
              "Lua script runtime error or protocol framing mismatch",
            ]
          : [
              "Amplifier channel protect, load short/open, or thermal shutdown",
              "Hardware I/O fault or firmware mismatch",
              "Network stream (Q-LAN / Dante / AES67 / Shift) sync failure",
            ],
        recommendedActions: [
          {
            description: `Read all controls on "${comp.name}" to inspect specific fault flags or reconnect triggers.`,
            tool: "qsys_get_component_controls",
            suggestedArgs: { ...(coreId ? { coreId } : {}), componentName: comp.name },
          },
        ],
      });
    } else if (comp.statusCode === QsysStatusCode.Compromised) {
      findings.push({
        id: nextId(),
        severity: "warning",
        component: comp.name,
        componentType: comp.type,
        category: "hardware_fault",
        summary: `${comp.name} (${comp.type}) is Compromised: ${comp.statusString}`,
        evidence: {
          statusCode: comp.statusCode,
          statusString: comp.statusString,
          alerts: comp.alerts,
        },
        probableCauses: [
          "Secondary/redundant LAN B link down while LAN A is active",
          "Partial channel fault, high temperature warning, or degraded stream",
          "Third-party device reachable but returning partial telemetry/warnings",
        ],
        recommendedActions: [
          {
            description: `Inspect detailed controls on "${comp.name}" to identify the degraded subsystem.`,
            tool: "qsys_get_component_controls",
            suggestedArgs: { ...(coreId ? { coreId } : {}), componentName: comp.name },
          },
        ],
      });
    } else if (comp.statusCode === QsysStatusCode.Initializing) {
      findings.push({
        id: nextId(),
        severity: "info",
        component: comp.name,
        componentType: comp.type,
        category: "initializing",
        summary: `${comp.name} (${comp.type}) is Initializing: ${comp.statusString}`,
        evidence: { statusCode: comp.statusCode, statusString: comp.statusString },
        probableCauses: [
          "Device recently booted or design was just pushed to the Core",
          "Firmware update in progress from Core to peripheral",
          "Plugin is completing initial TCP/HTTP handshake",
        ],
        recommendedActions: [
          {
            description: "Wait 15–30 seconds and re-check status; if stuck in Initializing, inspect network/auth.",
            tool: "qsys_get_component_controls",
            suggestedArgs: { ...(coreId ? { coreId } : {}), componentName: comp.name },
          },
        ],
      });
    }

    // Alert-level findings even when statusCode === OK
    for (const alert of comp.alerts) {
      const lowerCtrl = alert.control.toLowerCase();
      if (/standby/.test(lowerCtrl)) {
        findings.push({
          id: nextId(),
          severity: "warning",
          component: comp.name,
          componentType: comp.type,
          category: "thermal_power",
          summary: `${comp.name}: ${alert.reason} (${alert.control}=${alert.string ?? alert.value})`,
          evidence: { control: alert.control, value: alert.value, string: alert.string },
          probableCauses: [
            "Amplifier or endpoint was placed in power-saving standby",
            "Auto-standby triggered after idle audio period",
          ],
          recommendedActions: [
            {
              description: `Wake "${comp.name}" out of Standby by setting "${alert.control}" to 0 (false).`,
              tool: "qsys_set_component",
              suggestedArgs: {
                ...(coreId ? { coreId } : {}),
                componentName: comp.name,
                controls: [{ name: alert.control, value: 0 }],
              },
            },
          ],
        });
      } else if (/mute/.test(lowerCtrl)) {
        findings.push({
          id: nextId(),
          severity: "info",
          component: comp.name,
          componentType: comp.type,
          category: "audio_signal",
          summary: `${comp.name}: ${alert.reason} (${alert.control}=${alert.string ?? alert.value})`,
          evidence: { control: alert.control, value: alert.value, string: alert.string },
          probableCauses: [
            "Intentionally muted by user/UCI/snapshot, OR accidental mute causing 'no audio' report",
          ],
          recommendedActions: [
            {
              description: `If the user reports no audio on "${comp.name}", unmute "${alert.control}" (verify gain is at a safe level first!).`,
              tool: "qsys_set_component",
              suggestedArgs: {
                ...(coreId ? { coreId } : {}),
                componentName: comp.name,
                controls: [{ name: alert.control, value: 0 }],
              },
            },
          ],
        });
      } else if (/clip|overload/.test(lowerCtrl)) {
        findings.push({
          id: nextId(),
          severity: "warning",
          component: comp.name,
          componentType: comp.type,
          category: "audio_signal",
          summary: `${comp.name}: ${alert.reason} (${alert.control})`,
          evidence: { control: alert.control, value: alert.value, string: alert.string },
          probableCauses: [
            "Input preamp gain or DSP gain stage is too hot for incoming source level",
          ],
          recommendedActions: [
            {
              description: `Inspect gain controls on "${comp.name}" and reduce gain by 6–10 dB.`,
              tool: "qsys_get_component_controls",
              suggestedArgs: { ...(coreId ? { coreId } : {}), componentName: comp.name },
            },
          ],
        });
      } else if (/temp|protect|thermal|overcurrent/.test(lowerCtrl)) {
        findings.push({
          id: nextId(),
          severity: "critical",
          component: comp.name,
          componentType: comp.type,
          category: "thermal_power",
          summary: `${comp.name}: ${alert.reason} (${alert.control}=${alert.string ?? alert.value})`,
          evidence: { control: alert.control, value: alert.value, string: alert.string },
          probableCauses: [
            "Rack ventilation/airflow blocked or cooling fan failure",
            "Speaker line impedance too low or short circuit on output",
          ],
          recommendedActions: [
            {
              description: "Reduce output drive or mute channel if overheating, and inspect rack airflow/speaker wiring.",
              requiresPhysicalOrDesignerCheck: true,
            },
          ],
        });
      }
    }
  }

  const notes: string[] = [];
  if (health.summary.totalComponents === 0) {
    notes.push(
      "No Named Components were returned by Component.GetComponents. In Q-SYS Designer, ensure components have a Code Name and Script Access set to 'External' or 'All'."
    );
  }
  if (health.core.isEmulator) {
    notes.push("Target is running in Q-SYS Designer Emulate mode (physical I/O peripherals are simulated).");
  }

  const findingCount = {
    critical: findings.filter((f) => f.severity === "critical").length,
    warning: findings.filter((f) => f.severity === "warning").length,
    info: findings.filter((f) => f.severity === "info").length,
  };

  return {
    timestamp: new Date().toISOString(),
    overallHealth: health.overallHealth,
    findingCount,
    findings,
    recentEngineStatusChanges: statusHistory.slice(-10),
    notes,
  };
}
