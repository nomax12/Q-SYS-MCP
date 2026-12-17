import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface CommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type CommandRunner = (
  binary: string,
  args: string[],
  timeoutMs: number
) => Promise<CommandResult>;

export interface NetaudioClientOptions {
  /** Override path to the `netaudio` binary (defaults to NETAUDIO_BIN env var or "netaudio"). */
  binary?: string;
  /** Optional Dante network interface name(s) or IPv4(s), comma-separated. */
  interfaceFilter?: string;
  /** Optional remote netaudio daemon URL (e.g. https://studio.local:...). */
  serverUrl?: string;
  /** Command execution timeout in ms (default 20000). */
  timeoutMs?: number;
  /** Injectable command runner for unit tests. */
  runner?: CommandRunner;
}

export interface DanteChannelInfo {
  number: number;
  name: string;
}

export interface DanteDeviceSummary {
  name: string;
  serverName: string;
  status: string;
  manufacturer?: string;
  model?: string;
  ip?: string;
  mac?: string;
  txCount: number;
  rxCount: number;
  sampleRateHz?: number;
  encodingBits?: number;
  latencyMs?: number;
  clockRole?: string;
  preferredLeader?: boolean;
  locked?: boolean;
  domain?: string;
  txChannels: DanteChannelInfo[];
  rxChannels: DanteChannelInfo[];
}

export interface DanteSubscription {
  rxDevice: string;
  rxChannel: string;
  rxChannelNumber?: number;
  txDevice: string;
  txChannel: string;
  state: string;
  severity: string;
  label: string;
  transport?: string;
  detail?: string;
}

export interface DanteDiagnosticFinding {
  severity: "critical" | "warning" | "info";
  category:
    | "device_offline"
    | "subscription_fault"
    | "sample_rate_mismatch"
    | "clock_issue"
    | "daemon_issue";
  device?: string;
  message: string;
  remediation: string;
}

export interface DanteDiagnosisResult {
  healthy: boolean;
  deviceCount: number;
  subscriptionCount: number;
  findingCount: { critical: number; warning: number; info: number };
  findings: DanteDiagnosticFinding[];
  devices: DanteDeviceSummary[];
  clockSummary?: unknown;
}

export interface ExpectedDanteRoute {
  txDevice: string;
  txChannel: string | number;
  rxDevice: string;
  rxChannel: string | number;
  /** Set true if the RX device is a Q-SYS Core Software Dante RX block (must be subscribed via QRC). */
  isQsysSoftwareDanteRx?: boolean;
  qsysComponentName?: string;
}

export interface DanteSelfHealAction {
  route: ExpectedDanteRoute;
  status: "already_subscribed" | "planned" | "applied" | "qsys_qrc_required" | "error";
  reason?: string;
  qsysToolCallHint?: {
    tool: "qsys_set_component";
    componentName: string;
    controls: Array<{ name: string; value: string }>;
  };
}

export interface DanteSelfHealResult {
  dryRun: boolean;
  passed: boolean;
  summary: {
    totalExpected: number;
    alreadySubscribed: number;
    planned: number;
    applied: number;
    qsysQrcRequired: number;
    errors: number;
  };
  actions: DanteSelfHealAction[];
}

const defaultRunner: CommandRunner = async (binary, args, timeoutMs) => {
  try {
    const { stdout, stderr } = await execFileAsync(binary, args, {
      timeout: timeoutMs,
      maxBuffer: 15 * 1024 * 1024, // netaudio --json device list includes histograms (~250KB+)
      windowsHide: true,
    });
    return { stdout: stdout ?? "", stderr: stderr ?? "", exitCode: 0 };
  } catch (err) {
    const e = err as {
      code?: string | number;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    if (e.code === "ENOENT") {
      throw new Error(
        `netaudio CLI binary "${binary}" not found on PATH. Install it with "pip install netaudio" or set NETAUDIO_BIN.`
      );
    }
    return {
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? e.message ?? "netaudio command failed",
      exitCode: typeof e.code === "number" ? e.code : 1,
    };
  }
};

function parseChannelMap(raw: unknown): DanteChannelInfo[] {
  if (!raw || typeof raw !== "object") return [];
  const entries = Object.entries(raw as Record<string, unknown>);
  return entries
    .map(([numStr, val]) => {
      const num = Number(numStr);
      const obj = (val && typeof val === "object" ? val : {}) as Record<string, unknown>;
      const name =
        typeof obj.name === "string"
          ? obj.name
          : typeof obj.friendly_name === "string"
            ? obj.friendly_name
            : String(numStr);
      return { number: Number.isFinite(num) ? num : 0, name };
    })
    .sort((a, b) => a.number - b.number);
}

function summarizeDevice(serverName: string, raw: Record<string, unknown>): DanteDeviceSummary {
  const channels = (raw.channels && typeof raw.channels === "object"
    ? raw.channels
    : {}) as Record<string, unknown>;
  const txChannels = parseChannelMap(channels.transmitters);
  const rxChannels = parseChannelMap(channels.receivers);

  const rawName =
    (typeof raw.name === "string" && raw.name) ||
    serverName.replace(/\.local\.?$/i, "");

  const ipv4 =
    (typeof raw.ipv4 === "string" && raw.ipv4) ||
    (typeof raw.ip === "string" && raw.ip) ||
    (typeof raw.address === "string" && raw.address) ||
    undefined;

  const mac =
    (typeof raw.mac === "string" && raw.mac) ||
    (typeof raw.mac_address === "string" && raw.mac_address) ||
    undefined;

  const sampleRateHz =
    typeof raw.sample_rate === "number"
      ? raw.sample_rate
      : typeof raw.sample_rate_hz === "number"
        ? raw.sample_rate_hz
        : undefined;

  const encodingBits =
    typeof raw.encoding === "number"
      ? raw.encoding
      : typeof raw.pcm_encoding === "number"
        ? raw.pcm_encoding
        : undefined;

  const latencyMs =
    typeof raw.active_latency_ms === "number"
      ? raw.active_latency_ms
      : typeof raw.latency_ms === "number"
        ? raw.latency_ms
        : undefined;

  const clockRole =
    (typeof raw.clock_role === "string" && raw.clock_role) ||
    (raw.is_clock_leader === true ? "Leader" : raw.is_clock_leader === false ? "Follower" : undefined);

  return {
    name: rawName,
    serverName,
    status: typeof raw.availability_state === "string" ? raw.availability_state : "online",
    manufacturer: typeof raw.manufacturer === "string" ? raw.manufacturer : undefined,
    model: typeof raw.model === "string" ? raw.model : typeof raw.model_id === "string" ? raw.model_id : undefined,
    ip: ipv4,
    mac,
    txCount: typeof raw.tx_count === "number" ? raw.tx_count : txChannels.length,
    rxCount: typeof raw.rx_count === "number" ? raw.rx_count : rxChannels.length,
    sampleRateHz,
    encodingBits,
    latencyMs,
    clockRole,
    preferredLeader: typeof raw.preferred_leader === "boolean" ? raw.preferred_leader : undefined,
    locked: typeof raw.locked === "boolean" ? raw.locked : undefined,
    domain: typeof raw.domain === "string" && raw.domain.length > 0 ? raw.domain : undefined,
    txChannels,
    rxChannels,
  };
}

function parseJsonLoose<T>(stdout: string): T {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error("netaudio returned empty output");
  }
  return JSON.parse(trimmed) as T;
}

/**
 * Wrapper around the `netaudio` CLI for local Dante discovery, routing, presets,
 * diagnostics, and self-healing without requiring the Dante Controller GUI.
 */
export class NetaudioClient {
  private readonly binary: string;
  private readonly interfaceFilter?: string;
  private readonly serverUrl?: string;
  private readonly timeoutMs: number;
  private readonly runner: CommandRunner;

  constructor(options: NetaudioClientOptions = {}) {
    this.binary = options.binary ?? process.env.NETAUDIO_BIN ?? "netaudio";
    this.interfaceFilter = options.interfaceFilter ?? process.env.NETAUDIO_INTERFACE;
    this.serverUrl = options.serverUrl ?? process.env.NETAUDIO_SERVER;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.runner = options.runner ?? defaultRunner;
  }

  private buildGlobalArgs(extra: string[], json = false): string[] {
    const args: string[] = ["--no-color"];
    if (json) args.push("--json");
    if (this.interfaceFilter) args.push("--interface", this.interfaceFilter);
    if (this.serverUrl) args.push("--server", this.serverUrl);
    return [...args, ...extra];
  }

  async runRaw(args: string[], json = false): Promise<CommandResult> {
    return this.runner(this.binary, this.buildGlobalArgs(args, json), this.timeoutMs);
  }

  async listDevices(nameFilter?: string): Promise<DanteDeviceSummary[]> {
    const extra = nameFilter ? ["-n", nameFilter, "device", "list"] : ["device", "list"];
    const res = await this.runRaw(extra, true);
    if (res.exitCode !== 0) {
      throw new Error(`netaudio device list failed: ${res.stderr || res.stdout}`);
    }

    const parsed = parseJsonLoose<Record<string, unknown>>(res.stdout);
    const danteMap =
      parsed.dante && typeof parsed.dante === "object"
        ? (parsed.dante as Record<string, unknown>)
        : parsed;

    const devices: DanteDeviceSummary[] = [];
    for (const [serverName, val] of Object.entries(danteMap)) {
      if (val && typeof val === "object" && !Array.isArray(val)) {
        devices.push(summarizeDevice(serverName, val as Record<string, unknown>));
      }
    }
    return devices.sort((a, b) => a.name.localeCompare(b.name));
  }

  async listSubscriptions(deviceName?: string): Promise<DanteSubscription[]> {
    const extra = deviceName
      ? ["-n", deviceName, "subscription", "list"]
      : ["subscription", "list"];
    const res = await this.runRaw(extra, true);
    if (res.exitCode !== 0) {
      throw new Error(`netaudio subscription list failed: ${res.stderr || res.stdout}`);
    }

    const trimmed = res.stdout.trim();
    if (!trimmed || trimmed.startsWith("No active subscriptions")) {
      return [];
    }

    const parsed = parseJsonLoose<unknown>(trimmed);
    if (!Array.isArray(parsed)) return [];

    return parsed.map((item) => {
      const obj = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
      const status = (obj.status && typeof obj.status === "object"
        ? obj.status
        : {}) as Record<string, unknown>;
      return {
        rxDevice: String(obj.rx_device ?? ""),
        rxChannel: String(obj.rx_channel ?? ""),
        rxChannelNumber:
          typeof obj.rx_channel_number === "number" ? obj.rx_channel_number : undefined,
        txDevice: String(obj.tx_device ?? ""),
        txChannel: String(obj.tx_channel ?? ""),
        state: String(status.state ?? "unknown"),
        severity: String(status.severity ?? "unknown"),
        label: String(status.label ?? status.status ?? "unknown"),
        transport: typeof status.transport === "string" ? status.transport : undefined,
        detail: typeof status.detail === "string" ? status.detail : undefined,
      };
    });
  }

  async setSubscription(options: {
    action: "add" | "remove";
    txDevice?: string;
    txChannel?: string | number;
    rxDevice: string;
    rxChannel?: string | number;
    dryRun?: boolean;
  }): Promise<{
    dryRun: boolean;
    action: "add" | "remove";
    command: string[];
    applied: boolean;
    output?: string;
    note?: string;
  }> {
    const args: string[] = ["subscription", options.action];
    if (options.action === "add") {
      if (!options.txDevice) {
        throw new Error("txDevice is required when action is 'add'.");
      }
      const txSpec =
        options.txChannel !== undefined
          ? `tx:${options.txChannel}@${options.txDevice}`
          : options.txDevice;
      const rxSpec =
        options.rxChannel !== undefined
          ? `rx:${options.rxChannel}@${options.rxDevice}`
          : options.rxDevice;
      args.push("--tx", txSpec, "--rx", rxSpec);
    } else {
      const rxSpec =
        options.rxChannel !== undefined
          ? `rx:${options.rxChannel}@${options.rxDevice}`
          : options.rxDevice;
      args.push("--rx", rxSpec);
    }

    const dryRun = options.dryRun ?? false;
    if (dryRun) {
      return {
        dryRun: true,
        action: options.action,
        command: [this.binary, ...args],
        applied: false,
        note: "Dry run — set dryRun=false to apply. Note: for Q-SYS Software Dante RX blocks, use qsys_set_component (channel.<N>.subscription.device/channel) instead.",
      };
    }

    const res = await this.runRaw(args, false);
    if (res.exitCode !== 0) {
      throw new Error(`netaudio subscription ${options.action} failed: ${res.stderr || res.stdout}`);
    }

    return {
      dryRun: false,
      action: options.action,
      command: [this.binary, ...args],
      applied: true,
      output: res.stdout.trim() || undefined,
    };
  }

  async renameDevice(options: {
    currentName: string;
    newName: string;
    dryRun?: boolean;
  }): Promise<{
    dryRun: boolean;
    previousName: string;
    newName: string;
    verified: boolean;
    warning?: string;
  }> {
    if (options.dryRun) {
      return {
        dryRun: true,
        previousName: options.currentName,
        newName: options.newName,
        verified: false,
        warning: "Dry run — set dryRun=false to rename the Dante device.",
      };
    }

    const res = await this.runRaw(
      ["-n", options.currentName, "device", "name", options.newName],
      false
    );

    // Some Dante hardware (e.g. Audio-Technica ATND1061) re-announces immediately on rename
    // and returns a non-standard ACK even when the rename succeeded. Always verify via device list.
    const devices = await this.listDevices();
    const verified = devices.some(
      (d) => d.name.toLowerCase() === options.newName.toLowerCase()
    );

    if (!verified && res.exitCode !== 0) {
      throw new Error(
        `Failed to rename Dante device "${options.currentName}" to "${options.newName}": ${res.stderr || res.stdout}`
      );
    }

    return {
      dryRun: false,
      previousName: options.currentName,
      newName: options.newName,
      verified,
      warning:
        res.exitCode !== 0 && verified
          ? `Device returned non-standard ACK during rename, but "${options.newName}" was verified online.`
          : undefined,
    };
  }

  async diagnose(): Promise<DanteDiagnosisResult> {
    const [devices, subscriptions, clockRes, issuesRes] = await Promise.all([
      this.listDevices(),
      this.listSubscriptions(),
      this.runRaw(["clock"], true).catch(() => null),
      this.runRaw(["issues"], true).catch(() => null),
    ]);

    const findings: DanteDiagnosticFinding[] = [];

    // 1. Offline devices
    for (const dev of devices) {
      if (dev.status !== "online") {
        findings.push({
          severity: "critical",
          category: "device_offline",
          device: dev.name,
          message: `Dante device "${dev.name}" is reporting status "${dev.status}".`,
          remediation:
            "Check physical network link/PoE, soft-reboot via netaudio device reboot, or power-cycle the switch PoE port.",
        });
      }
    }

    // 2. Sample rate mismatch across online devices
    const rates = new Set(
      devices
        .filter((d) => d.status === "online" && d.sampleRateHz !== undefined)
        .map((d) => d.sampleRateHz!)
    );
    if (rates.size > 1) {
      findings.push({
        severity: "critical",
        category: "sample_rate_mismatch",
        message: `Dante sample rate mismatch across online devices: ${[...rates].join(" Hz, ")} Hz.`,
        remediation:
          "Align all devices to a single sample rate (typically 48000 Hz) via netaudio device config.",
      });
    }

    // 3. Subscription faults
    for (const sub of subscriptions) {
      if (sub.severity !== "ok" && sub.state !== "connected") {
        findings.push({
          severity: "critical",
          category: "subscription_fault",
          device: sub.rxDevice,
          message: `Subscription ${sub.rxDevice}:${sub.rxChannel} <- ${sub.txDevice}:${sub.txChannel} is "${sub.label}" (${sub.state}).`,
          remediation:
            "Verify TX device is online and channel name matches, then re-subscribe via dante_set_subscription (or qsys_set_component for Q-SYS Software Dante RX).",
        });
      }
    }

    // 4. Clock check
    let clockSummary: unknown;
    if (clockRes && clockRes.exitCode === 0 && clockRes.stdout.trim()) {
      try {
        clockSummary = JSON.parse(clockRes.stdout.trim());
      } catch {
        clockSummary = clockRes.stdout.trim();
      }
    }

    const leaders = devices.filter(
      (d) => d.status === "online" && d.clockRole?.toLowerCase() === "leader"
    );
    if (devices.length > 1 && leaders.length === 0) {
      findings.push({
        severity: "warning",
        category: "clock_issue",
        message: "No PTP clock leader detected among discovered Dante devices.",
        remediation: "Check multicast PTP traffic (IGMP/QoS) on the AV switch and verify Preferred Leader.",
      });
    } else if (leaders.length > 1) {
      findings.push({
        severity: "critical",
        category: "clock_issue",
        message: `Multiple PTP clock leaders detected (${leaders.map((l) => l.name).join(", ")}).`,
        remediation: "Check switch VLAN/IGMP/PTPv1 multicast forwarding — devices may be clock-isolated.",
      });
    }

    // 5. Daemon-reported issues (optional — daemon may not be running)
    if (issuesRes && issuesRes.exitCode === 0 && issuesRes.stdout.trim()) {
      try {
        const parsedIssues = JSON.parse(issuesRes.stdout.trim());
        if (Array.isArray(parsedIssues)) {
          for (const issue of parsedIssues) {
            findings.push({
              severity: "warning",
              category: "daemon_issue",
              message: typeof issue === "string" ? issue : JSON.stringify(issue),
              remediation: "Inspect netaudio events/diagnostics for the affected device.",
            });
          }
        }
      } catch {
        // Ignore non-JSON daemon status text when daemon isn't running
      }
    }

    const critical = findings.filter((f) => f.severity === "critical").length;
    const warning = findings.filter((f) => f.severity === "warning").length;
    const info = findings.filter((f) => f.severity === "info").length;

    return {
      healthy: critical === 0,
      deviceCount: devices.length,
      subscriptionCount: subscriptions.length,
      findingCount: { critical, warning, info },
      findings,
      devices,
      clockSummary,
    };
  }

  async presetAction(options: {
    action: "save" | "load" | "show" | "list";
    filePath?: string;
    deviceFilter?: string;
    dryRun?: boolean;
  }): Promise<{
    action: string;
    dryRun: boolean;
    output: string;
  }> {
    const dryRun = options.action === "load" ? (options.dryRun ?? true) : false;
    const effectiveAction = options.action === "load" && dryRun ? "show" : options.action;

    const args: string[] = [];
    if (options.deviceFilter) {
      args.push("-n", options.deviceFilter);
    }
    args.push("preset", effectiveAction);
    if (options.filePath && effectiveAction !== "list") {
      args.push(options.filePath);
    }

    const res = await this.runRaw(args, false);
    if (res.exitCode !== 0) {
      throw new Error(`netaudio preset ${effectiveAction} failed: ${res.stderr || res.stdout}`);
    }

    return {
      action: effectiveAction,
      dryRun,
      output: res.stdout.trim() || `Preset ${effectiveAction} completed.`,
    };
  }

  /**
   * Reconciles live Dante subscriptions against an expected golden route list,
   * automatically healing missing third-party RX routes via `netaudio` and flagging
   * Q-SYS Software Dante RX routes with exact `qsys_set_component` calls.
   */
  async selfHealRoutes(
    expectedRoutes: ExpectedDanteRoute[],
    dryRun = true
  ): Promise<DanteSelfHealResult> {
    const liveSubs = await this.listSubscriptions();
    const actions: DanteSelfHealAction[] = [];

    for (const route of expectedRoutes) {
      const existing = liveSubs.find(
        (s) =>
          s.rxDevice.toLowerCase() === route.rxDevice.toLowerCase() &&
          (s.rxChannel.toLowerCase() === String(route.rxChannel).toLowerCase() ||
            String(s.rxChannelNumber ?? "") === String(route.rxChannel)) &&
          s.txDevice.toLowerCase() === route.txDevice.toLowerCase() &&
          s.txChannel.toLowerCase() === String(route.txChannel).toLowerCase() &&
          (s.severity === "ok" || s.state === "connected")
      );

      if (existing) {
        actions.push({ route, status: "already_subscribed" });
        continue;
      }

      if (route.isQsysSoftwareDanteRx) {
        const chNum =
          typeof route.rxChannel === "number"
            ? route.rxChannel
            : Number(String(route.rxChannel).match(/\d+/)?.[0] ?? 1);
        actions.push({
          route,
          status: "qsys_qrc_required",
          reason:
            "Q-SYS Software Dante RX blocks manage subscriptions via QRC. Call qsys_set_component with the controls below.",
          qsysToolCallHint: {
            tool: "qsys_set_component",
            componentName: route.qsysComponentName ?? "Software_Dante_RX_Software-Dante-RX-1",
            controls: [
              { name: `channel.${chNum}.subscription.device`, value: route.txDevice },
              { name: `channel.${chNum}.subscription.channel`, value: String(route.txChannel) },
            ],
          },
        });
        continue;
      }

      if (dryRun) {
        actions.push({
          route,
          status: "planned",
          reason: "Dry run — set dryRun=false to restore this Dante subscription.",
        });
        continue;
      }

      try {
        await this.setSubscription({
          action: "add",
          txDevice: route.txDevice,
          txChannel: route.txChannel,
          rxDevice: route.rxDevice,
          rxChannel: route.rxChannel,
          dryRun: false,
        });
        actions.push({ route, status: "applied" });
      } catch (err) {
        actions.push({
          route,
          status: "error",
          reason: (err as Error).message,
        });
      }
    }

    const alreadySubscribed = actions.filter((a) => a.status === "already_subscribed").length;
    const planned = actions.filter((a) => a.status === "planned").length;
    const applied = actions.filter((a) => a.status === "applied").length;
    const qsysQrcRequired = actions.filter((a) => a.status === "qsys_qrc_required").length;
    const errors = actions.filter((a) => a.status === "error").length;

    return {
      dryRun,
      passed: errors === 0,
      summary: {
        totalExpected: expectedRoutes.length,
        alreadySubscribed,
        planned,
        applied,
        qsysQrcRequired,
        errors,
      },
      actions,
    };
  }
}
