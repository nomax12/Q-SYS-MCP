import type { CoreManager } from "../qrc/manager.js";
import type { QrcComponentInfo } from "../qrc/types.js";

export type RoomProfile =
  | "test_bench"
  | "conference_room"
  | "divisible_room"
  | "auditorium"
  | "custom";

export type DeviceRole =
  | "core"
  | "amp"
  | "dsp_io"
  | "video_endpoint"
  | "camera"
  | "touchscreen"
  | "microphone"
  | "display"
  | "switcher"
  | "other";

export type DeviceProtocol =
  | "qdp"
  | "dante"
  | "aes67"
  | "tcp"
  | "udp"
  | "http"
  | "serial"
  | "other";

/**
 * Unified device shape compatible with QDP discovery output as well as
 * third-party AV devices (Dante/AES67, displays, switchers, cameras, etc.).
 */
export interface DiscoveredNetworkDevice {
  name: string;
  type?: string;
  platform?: string;
  partNumber?: string;
  firmwareVersion?: string;
  lanAIp?: string;
  lanBIp?: string;
  sourceIp?: string;
  isCore?: boolean;
  designName?: string;
  manufacturer?: string;
  model?: string;
  protocol?: DeviceProtocol;
  port?: number;
  role?: DeviceRole;
}

export interface BaselineControlSetting {
  name: string;
  value: number | string;
  description?: string;
}

export interface ExpectedComponentSpec {
  codeName: string;
  componentType: string;
  required: boolean;
  purpose: string;
  scriptAccess: "External" | "All";
  baselineControls?: BaselineControlSetting[];
  isSnapshotBank?: boolean;
  snapshotBankNumber?: number;
}

export interface DesignerInventoryItem {
  deviceName: string;
  qsysModel: string;
  ip?: string;
  firmwareVersion?: string;
  role: DeviceRole;
  notes?: string;
}

export interface WiringStep {
  from: string;
  to: string;
  signalType: "audio" | "video" | "control" | "dante_aes67" | "usb";
  notes?: string;
}

export interface ThirdPartyDevicePlan {
  name: string;
  manufacturer?: string;
  model?: string;
  ip?: string;
  port?: number;
  protocol: DeviceProtocol;
  integrationMethod: "dynamic_device_host" | "qplug" | "dante_aes67";
  notes: string;
}

export interface SetupGuideInput {
  roomName: string;
  roomProfile: RoomProfile;
  devices: DiscoveredNetworkDevice[];
  includeDynamicDeviceHost?: boolean;
  customComponents?: ExpectedComponentSpec[];
}

export interface SetupGuideResult {
  roomName: string;
  roomProfile: RoomProfile;
  targetCore?: {
    name: string;
    platform: string;
    ip?: string;
    firmwareVersion?: string;
  };
  warnings: string[];
  inventory: DesignerInventoryItem[];
  dspSkeleton: ExpectedComponentSpec[];
  wiring: WiringStep[];
  thirdPartyDevices: ThirdPartyDevicePlan[];
  expectedContract: ExpectedComponentSpec[];
  markdownGuide: string;
}

export interface SkeletonComponentCheck {
  codeName: string;
  componentType: string;
  required: boolean;
  status: "ok" | "initializing" | "degraded" | "case_or_typo_mismatch" | "missing";
  matchedLiveName?: string;
  matchedLiveType?: string;
  liveStatusString?: string;
  liveStatusCode?: number;
  remediation?: string;
}

export interface SkeletonVerificationResult {
  coreId: string;
  designName: string;
  platform: string;
  passed: boolean;
  summary: {
    expectedTotal: number;
    requiredTotal: number;
    ok: number;
    initializing: number;
    degraded: number;
    mismatched: number;
    missingRequired: number;
    missingOptional: number;
  };
  checks: SkeletonComponentCheck[];
  extraComponents: Array<{ name: string; type: string }>;
  nextStep: string;
}

export interface CommissionActionResult {
  component: string;
  action: "set_component" | "save_snapshot";
  controls?: Array<{ name: string; value: number | string }>;
  snapshotBank?: number;
  status: "planned" | "applied" | "skipped" | "error";
  reason?: string;
  auditId?: string;
}

export interface CommissionResult {
  coreId: string;
  dryRun: boolean;
  batchId?: string;
  passed: boolean;
  actions: CommissionActionResult[];
  summary: {
    planned: number;
    applied: number;
    skipped: number;
    errors: number;
  };
  rollbackHint?: string;
}

function getDeviceIp(d: DiscoveredNetworkDevice): string | undefined {
  return d.lanAIp || d.sourceIp || d.lanBIp;
}

function isQsysDevice(d: DiscoveredNetworkDevice): boolean {
  if (d.isCore) return true;
  if (d.protocol === "qdp") return true;
  const hay = `${d.manufacturer ?? ""} ${d.platform ?? ""} ${d.type ?? ""} ${d.model ?? ""} ${d.partNumber ?? ""}`.toLowerCase();
  return (
    /\bqsc\b|\bq-sys\b|\bqsys\b/.test(hay) ||
    /\b(core\s*\d|core\s*nano|cx-q|spa-q|nv-32|nv-21|nv-1|tsc-|nc-|ptz-|qio-|i\/o-|nm-t1|pl-|ad-)\b/.test(hay)
  );
}

function inferDeviceRole(d: DiscoveredNetworkDevice): DeviceRole {
  if (d.role) return d.role;
  if (d.isCore) return "core";
  const hay = `${d.platform ?? ""} ${d.type ?? ""} ${d.model ?? ""} ${d.partNumber ?? ""} ${d.name}`.toLowerCase();
  if (/\bcore\b/.test(hay)) return "core";
  if (/\b(cx-q|spa-q|dpa-q|amp|amplifier)\b/.test(hay)) return "amp";
  if (/\b(nv-32|nv-21|nv-1|video|encoder|decoder)\b/.test(hay)) return "video_endpoint";
  if (/\b(nc-|ptz-|camera|cam)\b/.test(hay)) return "camera";
  if (/\b(tsc-|touch|panel)\b/.test(hay)) return "touchscreen";
  if (/\b(nm-t1|mxa|ulxd|shure|mic|microphone)\b/.test(hay)) return "microphone";
  if (/\b(qio-|i\/o-|io-8|io-22|dante|aes67)\b/.test(hay)) return "dsp_io";
  if (/\b(display|tv|samsung|sony|lg|bravia|projector)\b/.test(hay)) return "display";
  if (/\b(switcher|matrix|extron|aurora|lightware)\b/.test(hay)) return "switcher";
  return "other";
}

function inferProtocol(d: DiscoveredNetworkDevice): DeviceProtocol {
  if (d.protocol) return d.protocol;
  if (isQsysDevice(d)) return "qdp";
  const hay = `${d.type ?? ""} ${d.model ?? ""} ${d.manufacturer ?? ""}`.toLowerCase();
  if (/dante/.test(hay)) return "dante";
  if (/aes67/.test(hay)) return "aes67";
  if (/http|rest/.test(hay)) return "http";
  if (/rs-?232|serial/.test(hay)) return "serial";
  return "tcp";
}

function baseSkeletonForProfile(profile: RoomProfile): {
  components: ExpectedComponentSpec[];
  wiring: WiringStep[];
} {
  switch (profile) {
    case "test_bench":
      return {
        components: [
          {
            codeName: "Test_Noise",
            componentType: "pink_noise_generator",
            required: true,
            purpose: "Internal test signal generator for live signal-path and meter verification.",
            scriptAccess: "External",
            baselineControls: [
              { name: "level", value: -20, description: "Safe -20 dB test signal level" },
              { name: "mute", value: 1, description: "Muted by default until testing" },
            ],
          },
          {
            codeName: "Program_Gain",
            componentType: "gain",
            required: true,
            purpose: "Primary program audio gain/mute control point.",
            scriptAccess: "External",
            baselineControls: [
              { name: "gain", value: 0, description: "Nominal 0 dB unity gain" },
              { name: "mute", value: 0, description: "Unmuted for active audio" },
            ],
          },
          {
            codeName: "Out_Meter",
            componentType: "meter",
            required: true,
            purpose: "Output RMS meter for qsys_trace_signal_path verification.",
            scriptAccess: "External",
          },
          {
            codeName: "Room_Presets",
            componentType: "snapshot_controller",
            required: true,
            purpose: "Snapshot Bank capturing Program_Gain (Bank 1 = Baseline, Bank 2 = All Mute).",
            scriptAccess: "External",
            isSnapshotBank: true,
            snapshotBankNumber: 1,
          },
        ],
        wiring: [
          { from: "Test_Noise (Out)", to: "Program_Gain (In)", signalType: "audio" },
          { from: "Program_Gain (Out)", to: "Out_Meter (In)", signalType: "audio" },
          {
            from: "Program_Gain",
            to: "Room_Presets (Snapshot Bank)",
            signalType: "control",
            notes: "Drag Program_Gain into Snapshot Bank 'Room_Presets'.",
          },
        ],
      };

    case "conference_room":
      return {
        components: [
          {
            codeName: "Mic_Mixer",
            componentType: "gain_sharing_automatic_mixer",
            required: true,
            purpose: "Room microphone automixer feeding far-end and local reinforcement.",
            scriptAccess: "External",
            baselineControls: [{ name: "mute", value: 0, description: "Mics live at baseline" }],
          },
          {
            codeName: "Program_Gain",
            componentType: "gain",
            required: true,
            purpose: "Program/presentation audio master gain and mute.",
            scriptAccess: "External",
            baselineControls: [
              { name: "gain", value: 0, description: "Nominal 0 dB unity gain" },
              { name: "mute", value: 0, description: "Unmuted" },
            ],
          },
          {
            codeName: "Out_Meter",
            componentType: "meter",
            required: true,
            purpose: "Final output RMS meter before amplifier/speaker outputs.",
            scriptAccess: "External",
          },
          {
            codeName: "Room_Presets",
            componentType: "snapshot_controller",
            required: true,
            purpose: "Room preset Snapshot Bank (Bank 1 = Presentation/Ready, Bank 2 = All Mute).",
            scriptAccess: "External",
            isSnapshotBank: true,
            snapshotBankNumber: 1,
          },
          {
            codeName: "System_Status",
            componentType: "status_combiner",
            required: false,
            purpose: "Aggregated hardware/peripheral status block for quick health checks.",
            scriptAccess: "External",
          },
        ],
        wiring: [
          { from: "Mic Inputs / Dante RX", to: "Mic_Mixer (Inputs)", signalType: "audio" },
          { from: "Program / USB Audio In", to: "Program_Gain (In)", signalType: "audio" },
          { from: "Program_Gain (Out)", to: "Out_Meter (In) -> Amp/Speaker Out", signalType: "audio" },
          {
            from: "All Inventory Status Pins",
            to: "System_Status (Inputs)",
            signalType: "control",
            notes: "Wire Core/Amp/NV/Touchscreen Status pins into Status Combiner.",
          },
        ],
      };

    case "divisible_room":
      return {
        components: [
          {
            codeName: "Room_Combiner",
            componentType: "room_combiner",
            required: true,
            purpose: "Controls Room A / Room B combine and divide wall states.",
            scriptAccess: "External",
          },
          {
            codeName: "RoomA_Gain",
            componentType: "gain",
            required: true,
            purpose: "Zone A speaker output gain and mute.",
            scriptAccess: "External",
            baselineControls: [
              { name: "gain", value: 0, description: "Nominal 0 dB" },
              { name: "mute", value: 0, description: "Unmuted" },
            ],
          },
          {
            codeName: "RoomB_Gain",
            componentType: "gain",
            required: true,
            purpose: "Zone B speaker output gain and mute.",
            scriptAccess: "External",
            baselineControls: [
              { name: "gain", value: 0, description: "Nominal 0 dB" },
              { name: "mute", value: 0, description: "Unmuted" },
            ],
          },
          {
            codeName: "Out_Meter",
            componentType: "meter",
            required: true,
            purpose: "Multi-channel output meter monitoring Zone A and Zone B.",
            scriptAccess: "External",
          },
          {
            codeName: "Room_Presets",
            componentType: "snapshot_controller",
            required: true,
            purpose: "Snapshot Bank (Bank 1 = Divided Baseline, Bank 2 = Combined).",
            scriptAccess: "External",
            isSnapshotBank: true,
            snapshotBankNumber: 1,
          },
        ],
        wiring: [
          { from: "Zone A & B Sources", to: "Room_Combiner (Room 1 & 2 Inputs)", signalType: "audio" },
          { from: "Room_Combiner (Out 1)", to: "RoomA_Gain (In) -> Out_Meter Ch 1", signalType: "audio" },
          { from: "Room_Combiner (Out 2)", to: "RoomB_Gain (In) -> Out_Meter Ch 2", signalType: "audio" },
        ],
      };

    case "auditorium":
      return {
        components: [
          {
            codeName: "FOH_Mixer",
            componentType: "mixer",
            required: true,
            purpose: "Primary matrix mixer routing stage, wireless mics, and playback to zones.",
            scriptAccess: "External",
          },
          {
            codeName: "House_Gain",
            componentType: "gain",
            required: true,
            purpose: "Main house PA output gain and mute.",
            scriptAccess: "External",
            baselineControls: [
              { name: "gain", value: 0, description: "Nominal 0 dB" },
              { name: "mute", value: 0, description: "Unmuted" },
            ],
          },
          {
            codeName: "Lobby_Gain",
            componentType: "gain",
            required: false,
            purpose: "Lobby/overflow zone output gain and mute.",
            scriptAccess: "External",
            baselineControls: [
              { name: "gain", value: -6, description: "Conservative -6 dB lobby level" },
              { name: "mute", value: 0, description: "Unmuted" },
            ],
          },
          {
            codeName: "Out_Meter",
            componentType: "meter",
            required: true,
            purpose: "House/zone output RMS meters.",
            scriptAccess: "External",
          },
          {
            codeName: "Room_Presets",
            componentType: "snapshot_controller",
            required: true,
            purpose: "Snapshot Bank (Bank 1 = Event Ready, Bank 2 = Intermission, Bank 3 = All Mute).",
            scriptAccess: "External",
            isSnapshotBank: true,
            snapshotBankNumber: 1,
          },
        ],
        wiring: [
          { from: "Stage / Wireless Mics / Playback", to: "FOH_Mixer (Inputs)", signalType: "audio" },
          { from: "FOH_Mixer (House Out)", to: "House_Gain -> Out_Meter -> Main Amps", signalType: "audio" },
          { from: "FOH_Mixer (Lobby Out)", to: "Lobby_Gain -> Lobby Amp", signalType: "audio" },
        ],
      };

    case "custom":
    default:
      return { components: [], wiring: [] };
  }
}

/**
 * Generates a minimal-GUI Q-SYS Designer setup guide + machine-readable expected
 * component contract from discovered network devices and a room profile.
 */
export function generateSetupGuide(input: SetupGuideInput): SetupGuideResult {
  const warnings: string[] = [];
  const inventory: DesignerInventoryItem[] = [];
  const thirdPartyDevices: ThirdPartyDevicePlan[] = [];

  let targetCore: SetupGuideResult["targetCore"];
  const qsysFirmwares = new Set<string>();

  let hasVideoEndpoints = false;
  let hasCameras = false;
  let hasDanteOrAes67 = false;
  let hasIpThirdParty = false;

  for (const d of input.devices) {
    const role = inferDeviceRole(d);
    const protocol = inferProtocol(d);
    const ip = getDeviceIp(d);

    if (isQsysDevice(d)) {
      if (d.firmwareVersion) {
        qsysFirmwares.add(d.firmwareVersion);
      }

      if (role === "core") {
        if (!targetCore) {
          targetCore = {
            name: d.name,
            platform: d.platform || d.model || d.type || "Q-SYS Core",
            ip,
            firmwareVersion: d.firmwareVersion,
          };
        } else {
          warnings.push(
            `Multiple Q-SYS Cores discovered ("${targetCore.name}" and "${d.name}"). Using "${targetCore.name}" as the primary target Core.`
          );
        }
        continue;
      }

      if (role === "video_endpoint") hasVideoEndpoints = true;
      if (role === "camera") hasCameras = true;

      inventory.push({
        deviceName: d.name,
        qsysModel: d.platform || d.model || d.type || "Q-SYS Peripheral",
        ip,
        firmwareVersion: d.firmwareVersion,
        role,
        notes: `Set Inventory Name to exact QDP name "${d.name}" so it binds immediately without showing Missing.`,
      });
    } else if (protocol === "dante" || protocol === "aes67") {
      hasDanteOrAes67 = true;
      thirdPartyDevices.push({
        name: d.name,
        manufacturer: d.manufacturer,
        model: d.model || d.type,
        ip,
        protocol,
        integrationMethod: "dante_aes67",
        notes: `Route ${protocol.toUpperCase()} audio into the Core via a Software Dante RX or AES67 Receiver block.`,
      });
    } else {
      hasIpThirdParty = true;
      thirdPartyDevices.push({
        name: d.name,
        manufacturer: d.manufacturer,
        model: d.model || d.type,
        ip,
        port: d.port,
        protocol,
        integrationMethod: "dynamic_device_host",
        notes:
          "Controlled via the single Dynamic_Device_Host .qplug (or a dedicated .qplug generated via qsys_generate_qplug) — no extra Designer wiring required.",
      });
    }
  }

  if (!targetCore) {
    warnings.push(
      "No Q-SYS Core was included in the discovered device list. Verify your Core is powered on and QDP/QRC is reachable, or set the Core model manually in Q-SYS Designer -> File -> Design Properties."
    );
  }

  if (qsysFirmwares.size > 1) {
    warnings.push(
      `Q-SYS firmware mismatch detected across discovered devices (${[...qsysFirmwares].join(", ")}). Align firmware with your Q-SYS Designer version before deploying.`
    );
  }

  const base = baseSkeletonForProfile(input.roomProfile);
  const dspSkeleton: ExpectedComponentSpec[] = [...base.components];
  const wiring: WiringStep[] = [...base.wiring];

  // Auto-add video/camera/Dante/Dynamic Device Host skeleton blocks when relevant devices are present
  if (hasVideoEndpoints && !dspSkeleton.some((c) => c.codeName === "Video_Router")) {
    dspSkeleton.push({
      codeName: "Video_Router",
      componentType: "video_router",
      required: true,
      purpose: "Routes discovered NV video encoders to decoders/displays.",
      scriptAccess: "External",
    });
    wiring.push({
      from: "NV Encoder HDMI/AV Streams",
      to: "Video_Router -> NV Decoder Outputs",
      signalType: "video",
    });
  }

  if (hasCameras && !dspSkeleton.some((c) => c.codeName === "Camera_Router")) {
    dspSkeleton.push({
      codeName: "Camera_Router",
      componentType: "camera_router",
      required: true,
      purpose: "Switches discovered Q-SYS NC/PTZ cameras to USB Video Bridge.",
      scriptAccess: "External",
    });
    wiring.push({
      from: "NC/PTZ Camera Streams",
      to: "Camera_Router -> Core USB Video Bridge",
      signalType: "video",
    });
  }

  if (hasDanteOrAes67 && !dspSkeleton.some((c) => c.codeName === "Network_Audio_RX")) {
    dspSkeleton.push({
      codeName: "Network_Audio_RX",
      componentType: "dante_or_aes67_rx",
      required: true,
      purpose: "Receives Dante/AES67 audio from discovered network audio devices.",
      scriptAccess: "External",
    });
    wiring.push({
      from: "Network_Audio_RX (Channels)",
      to: "Mic_Mixer / Program_Gain",
      signalType: "dante_aes67",
    });
  }

  const shouldIncludeHost = input.includeDynamicDeviceHost ?? hasIpThirdParty;
  if (shouldIncludeHost && !dspSkeleton.some((c) => c.codeName === "Dynamic_Device_Host")) {
    dspSkeleton.push({
      codeName: "Dynamic_Device_Host",
      componentType: "plugin",
      required: false,
      purpose:
        "Single reusable .qplug bridge allowing the MCP server to add, poll, and control third-party IP devices at runtime without reopening Designer.",
      scriptAccess: "All",
    });
  }

  if (input.customComponents?.length) {
    for (const custom of input.customComponents) {
      const idx = dspSkeleton.findIndex(
        (c) => c.codeName.toLowerCase() === custom.codeName.toLowerCase()
      );
      if (idx >= 0) {
        dspSkeleton[idx] = custom;
      } else {
        dspSkeleton.push(custom);
      }
    }
  }

  const markdownGuide = renderMarkdownGuide({
    roomName: input.roomName,
    roomProfile: input.roomProfile,
    targetCore,
    warnings,
    inventory,
    dspSkeleton,
    wiring,
    thirdPartyDevices,
  });

  return {
    roomName: input.roomName,
    roomProfile: input.roomProfile,
    targetCore,
    warnings,
    inventory,
    dspSkeleton,
    wiring,
    thirdPartyDevices,
    expectedContract: dspSkeleton,
    markdownGuide,
  };
}

function renderMarkdownGuide(data: Omit<SetupGuideResult, "expectedContract" | "markdownGuide">): string {
  const lines: string[] = [];
  lines.push(`# Minimal-GUI Q-SYS Designer Setup Guide — ${data.roomName}`);
  lines.push(`**Profile:** \`${data.roomProfile}\``);
  lines.push("");

  if (data.warnings.length > 0) {
    lines.push("## Warnings");
    for (const w of data.warnings) {
      lines.push(`- ${w}`);
    }
    lines.push("");
  }

  lines.push("## Step 1 — Core & One-Time QRC Check");
  if (data.targetCore) {
    lines.push(
      `1. In Q-SYS Designer (**File → Design Properties**), select **${data.targetCore.platform}** and set Core Name to \`${data.targetCore.name}\`${data.targetCore.ip ? ` (${data.targetCore.ip})` : ""}.`
    );
  } else {
    lines.push(
      "1. In Q-SYS Designer (**File → Design Properties**), select your Core model and Name."
    );
  }
  lines.push(
    "2. In **Core Manager → Network → Services**, confirm **Q-SYS External Control Protocol (Port 1710)** is enabled on the Core LAN interface."
  );
  lines.push("");

  lines.push("## Step 2 — Add Discovered Q-SYS Inventory");
  if (data.inventory.length === 0) {
    lines.push("_No external Q-SYS peripherals discovered; Core-only design._");
  } else {
    lines.push("| Exact Inventory Name | Q-SYS Model | Role | IP | Firmware |");
    lines.push("|---|---|---|---|---|");
    for (const item of data.inventory) {
      lines.push(
        `| \`${item.deviceName}\` | ${item.qsysModel} | ${item.role} | ${item.ip ?? "—"} | ${item.firmwareVersion ?? "—"} |`
      );
    }
    lines.push("");
    lines.push(
      "> Drag each device's **Status** (and Audio/Video I/O) component onto the schematic. Keep **Inventory Name** identical to the table above."
    );
  }
  lines.push("");

  lines.push("## Step 3 — Drop Minimal DSP Skeleton & Set Script Access");
  lines.push(
    "Add only the blocks below, set each block's **Code Name** exactly as shown, and set **Script Access** to **`External`** (or **`All`**):"
  );
  lines.push("");
  lines.push("| Code Name | Block Type | Script Access | Required | Purpose |");
  lines.push("|---|---|---|---|---|");
  for (const comp of data.dspSkeleton) {
    lines.push(
      `| \`${comp.codeName}\` | \`${comp.componentType}\` | \`${comp.scriptAccess}\` | ${comp.required ? "Yes" : "Optional"} | ${comp.purpose} |`
    );
  }
  lines.push("");

  if (data.wiring.length > 0) {
    lines.push("### Signal & Control Wiring");
    for (let i = 0; i < data.wiring.length; i++) {
      const w = data.wiring[i]!;
      lines.push(
        `${i + 1}. **[${w.signalType.toUpperCase()}]** \`${w.from}\` → \`${w.to}\`${w.notes ? ` — ${w.notes}` : ""}`
      );
    }
    lines.push("");
  }

  if (data.thirdPartyDevices.length > 0) {
    lines.push("## Step 4 — Third-Party Network Devices (No Extra GUI Wiring)");
    for (const dev of data.thirdPartyDevices) {
      const endpoint = dev.ip ? `${dev.ip}${dev.port ? `:${dev.port}` : ""}` : "IP TBD";
      lines.push(
        `- **${dev.name}** (${[dev.manufacturer, dev.model].filter(Boolean).join(" ") || dev.protocol.toUpperCase()}, \`${endpoint}\`) → **${dev.integrationMethod}**: ${dev.notes}`
      );
    }
    lines.push("");
  }

  lines.push("## Step 5 — Push to Core & Hand Off to MCP");
  lines.push("1. Click **File → Save to Core & Run** in Q-SYS Designer.");
  lines.push(
    "2. Tell your AI agent it's live so it can run `qsys_verify_skeleton` followed by `qsys_commission_skeleton` (gains, mutes, baseline snapshot, and readiness check)."
  );

  return lines.join("\n");
}

function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Verifies a live running Q-SYS Core against an expected DSP skeleton contract.
 */
export async function verifySkeletonAgainstCore(
  manager: CoreManager,
  expectedContract: ExpectedComponentSpec[],
  coreId?: string
): Promise<SkeletonVerificationResult> {
  const core = manager.resolveCore(coreId);
  const [engineStatus, liveComponents] = await Promise.all([
    core.client.getStatus(),
    core.client.getComponents(),
  ]);

  const liveByExact = new Map<string, QrcComponentInfo>();
  const liveByNormalized = new Map<string, QrcComponentInfo>();
  for (const c of liveComponents) {
    liveByExact.set(c.Name, c);
    liveByNormalized.set(normalizeName(c.Name), c);
  }

  const matchedLiveNames = new Set<string>();
  const checks: SkeletonComponentCheck[] = [];

  for (const spec of expectedContract) {
    const exact = liveByExact.get(spec.codeName);
    if (exact) {
      matchedLiveNames.add(exact.Name);
      let liveStatusCode: number | undefined;
      let liveStatusString: string | undefined;

      try {
        const ctrlInfo = await core.client.getComponentControls(exact.Name);
        const statusCtrl = ctrlInfo.Controls.find((ctrl) => ctrl.Name === "status");
        if (statusCtrl) {
          liveStatusCode = typeof statusCtrl.Value === "number" ? statusCtrl.Value : undefined;
          liveStatusString = statusCtrl.String;
        }
      } catch {
        // Non-fatal: some components (e.g. Snapshot Controller) may not expose status controls
      }

      const isInitializing =
        liveStatusCode !== undefined
          ? liveStatusCode === 5
          : liveStatusString !== undefined && /\binitializing\b/i.test(liveStatusString);

      const isDegraded =
        !isInitializing &&
        (liveStatusCode !== undefined
          ? liveStatusCode >= 1 && liveStatusCode <= 4
          : liveStatusString !== undefined &&
            /\b(compromised|fault|missing|not present|error|offline)\b/i.test(liveStatusString));

      const status: SkeletonComponentCheck["status"] = isInitializing
        ? "initializing"
        : isDegraded
          ? "degraded"
          : "ok";

      checks.push({
        codeName: spec.codeName,
        componentType: spec.componentType,
        required: spec.required,
        status,
        matchedLiveName: exact.Name,
        matchedLiveType: exact.Type,
        liveStatusCode,
        liveStatusString,
        remediation: isInitializing
          ? `Component "${exact.Name}" is still initializing ("${liveStatusString ?? liveStatusCode}"). Wait a few seconds and re-run qsys_verify_skeleton.`
          : isDegraded
            ? `Component "${exact.Name}" is present but reporting status "${liveStatusString ?? liveStatusCode}". Check hardware connection / Inventory name.`
            : undefined,
      });
      continue;
    }

    const fuzzy = liveByNormalized.get(normalizeName(spec.codeName));
    if (fuzzy) {
      matchedLiveNames.add(fuzzy.Name);
      checks.push({
        codeName: spec.codeName,
        componentType: spec.componentType,
        required: spec.required,
        status: "case_or_typo_mismatch",
        matchedLiveName: fuzzy.Name,
        matchedLiveType: fuzzy.Type,
        remediation: `Found "${fuzzy.Name}" on Core instead of "${spec.codeName}". Rename its Code Name in Q-SYS Designer or update the contract.`,
      });
      continue;
    }

    checks.push({
      codeName: spec.codeName,
      componentType: spec.componentType,
      required: spec.required,
      status: "missing",
      remediation: `Not visible over QRC. In Q-SYS Designer, verify "${spec.codeName}" exists, has exact Code Name "${spec.codeName}", and has Script Access set to "${spec.scriptAccess}" (or "All"), then Save to Core & Run.`,
    });
  }

  const extraComponents = liveComponents
    .filter((c) => !matchedLiveNames.has(c.Name))
    .map((c) => ({ name: c.Name, type: c.Type }));

  const ok = checks.filter((c) => c.status === "ok").length;
  const initializing = checks.filter((c) => c.status === "initializing").length;
  const degraded = checks.filter((c) => c.status === "degraded").length;
  const mismatched = checks.filter((c) => c.status === "case_or_typo_mismatch").length;
  const missingRequired = checks.filter((c) => c.status === "missing" && c.required).length;
  const missingOptional = checks.filter((c) => c.status === "missing" && !c.required).length;
  const requiredTotal = checks.filter((c) => c.required).length;

  const passed =
    missingRequired === 0 &&
    mismatched === 0 &&
    degraded === 0;

  const nextStep = !passed
    ? "Fix the missing, mismatched, or degraded components listed in `checks` in Q-SYS Designer, click Save to Core & Run, and re-run qsys_verify_skeleton."
    : initializing > 0
      ? "Skeleton components are present, but one or more components are still initializing. Wait a few seconds and re-run qsys_verify_skeleton before commissioning."
      : "Skeleton verified! Run qsys_commission_skeleton (dryRun: true first, then dryRun: false) to apply baseline gains, mutes, and save Snapshot Bank 1.";

  return {
    coreId: core.config.id,
    designName: engineStatus.DesignName,
    platform: engineStatus.Platform,
    passed,
    summary: {
      expectedTotal: expectedContract.length,
      requiredTotal,
      ok,
      initializing,
      degraded,
      mismatched,
      missingRequired,
      missingOptional,
    },
    checks,
    extraComponents,
    nextStep,
  };
}

/**
 * Applies baseline commissioning controls (nominal gains/mutes) and saves baseline snapshots
 * for a verified DSP skeleton, respecting CoreManager safety guardrails and audit/rollback.
 */
export async function commissionSkeletonOnCore(
  manager: CoreManager,
  expectedContract: ExpectedComponentSpec[],
  options: { coreId?: string; dryRun?: boolean; saveBaselineSnapshot?: boolean } = {}
): Promise<CommissionResult> {
  const core = manager.resolveCore(options.coreId);
  const dryRun = options.dryRun ?? true;
  const saveBaselineSnapshot = options.saveBaselineSnapshot ?? true;
  const batchId = dryRun ? undefined : `commission-${Date.now()}`;

  const liveComponents = await core.client.getComponents();
  const liveNames = new Set(liveComponents.map((c) => c.Name));

  const actions: CommissionActionResult[] = [];

  // 1. Apply baseline control settings for each component
  for (const spec of expectedContract) {
    if (!spec.baselineControls || spec.baselineControls.length === 0) continue;

    if (!liveNames.has(spec.codeName)) {
      actions.push({
        component: spec.codeName,
        action: "set_component",
        controls: spec.baselineControls.map((c) => ({ name: c.name, value: c.value })),
        status: "skipped",
        reason: `Component "${spec.codeName}" is not present on Core "${core.config.id}".`,
      });
      continue;
    }

    // Validate write guardrails even in dryRun so safety violations surface upfront
    let guardrailError: string | undefined;
    for (const ctrl of spec.baselineControls) {
      try {
        manager.assertWritable(core, `${spec.codeName}.${ctrl.name}`, ctrl.value);
      } catch (err) {
        guardrailError = (err as Error).message;
        break;
      }
    }

    if (guardrailError) {
      actions.push({
        component: spec.codeName,
        action: "set_component",
        controls: spec.baselineControls.map((c) => ({ name: c.name, value: c.value })),
        status: "error",
        reason: guardrailError,
      });
      continue;
    }

    if (dryRun) {
      actions.push({
        component: spec.codeName,
        action: "set_component",
        controls: spec.baselineControls.map((c) => ({ name: c.name, value: c.value })),
        status: "planned",
        reason: "Dry run — set dryRun=false to apply.",
      });
      continue;
    }

    try {
      const controlNames = spec.baselineControls.map((c) => c.name);
      let previousValue: unknown;
      try {
        previousValue = await core.client.getComponentValues(spec.codeName, controlNames);
      } catch {
        // Non-fatal if previous read fails
      }

      const qrcControls = spec.baselineControls.map((c) => ({ Name: c.name, Value: c.value }));
      await core.client.setComponentValues(spec.codeName, qrcControls);

      const audit = manager.recordAudit({
        coreId: core.config.id,
        action: "set_component",
        target: spec.codeName,
        previousValue,
        newValue: qrcControls,
        batchId,
      });

      actions.push({
        component: spec.codeName,
        action: "set_component",
        controls: spec.baselineControls.map((c) => ({ name: c.name, value: c.value })),
        status: "applied",
        auditId: audit.id,
      });
    } catch (err) {
      actions.push({
        component: spec.codeName,
        action: "set_component",
        controls: spec.baselineControls.map((c) => ({ name: c.name, value: c.value })),
        status: "error",
        reason: (err as Error).message,
      });
    }
  }

  // 2. Optionally save baseline Snapshot Bank(s) after control baselines are set
  const hasBaselineErrors = actions.some(
    (a) => a.action === "set_component" && a.status === "error"
  );

  if (saveBaselineSnapshot) {
    for (const spec of expectedContract) {
      if (!spec.isSnapshotBank) continue;
      const bank = spec.snapshotBankNumber ?? 1;

      if (hasBaselineErrors) {
        actions.push({
          component: spec.codeName,
          action: "save_snapshot",
          snapshotBank: bank,
          status: "skipped",
          reason:
            "Skipped baseline snapshot save because one or more baseline control writes failed.",
        });
        continue;
      }

      if (!liveNames.has(spec.codeName)) {
        actions.push({
          component: spec.codeName,
          action: "save_snapshot",
          snapshotBank: bank,
          status: "skipped",
          reason: `Snapshot Bank "${spec.codeName}" is not present on Core "${core.config.id}".`,
        });
        continue;
      }

      try {
        manager.assertWritable(core, `${spec.codeName}.save_snapshot`);
      } catch (err) {
        actions.push({
          component: spec.codeName,
          action: "save_snapshot",
          snapshotBank: bank,
          status: "error",
          reason: (err as Error).message,
        });
        continue;
      }

      if (dryRun) {
        actions.push({
          component: spec.codeName,
          action: "save_snapshot",
          snapshotBank: bank,
          status: "planned",
          reason: `Dry run — will save baseline state to Snapshot Bank "${spec.codeName}" slot ${bank}.`,
        });
        continue;
      }

      try {
        await core.client.saveSnapshot(spec.codeName, bank);
        const audit = manager.recordAudit({
          coreId: core.config.id,
          action: "save_snapshot",
          target: spec.codeName,
          newValue: { bank },
          batchId,
        });
        actions.push({
          component: spec.codeName,
          action: "save_snapshot",
          snapshotBank: bank,
          status: "applied",
          auditId: audit.id,
        });
      } catch (err) {
        actions.push({
          component: spec.codeName,
          action: "save_snapshot",
          snapshotBank: bank,
          status: "error",
          reason: (err as Error).message,
        });
      }
    }
  }

  const planned = actions.filter((a) => a.status === "planned").length;
  const applied = actions.filter((a) => a.status === "applied").length;
  const skipped = actions.filter((a) => a.status === "skipped").length;
  const errors = actions.filter((a) => a.status === "error").length;

  return {
    coreId: core.config.id,
    dryRun,
    batchId,
    passed: errors === 0,
    actions,
    summary: { planned, applied, skipped, errors },
    rollbackHint:
      !dryRun && batchId && applied > 0
        ? `To undo control writes from this commissioning run, call qsys_rollback with batchId="${batchId}" (note: Snapshot Bank overwrites cannot be reversed by qsys_rollback).`
        : undefined,
  };
}
