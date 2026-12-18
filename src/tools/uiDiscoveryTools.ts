import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CoreManager } from "../qrc/manager.js";
import {
  exportControlMap,
  runQrwcPreflight,
  validateControlsManifest,
} from "../discovery/uiDiscovery.js";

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

const QSYS_CONTROL_ARCHETYPES_GUIDE = `# Q-SYS Control Archetypes & Manifest Reference

## 1. Q-SYS Control State Model (\`IControlState\`)
Controls exposed over QRC / QRWC carry structured state fields:
- \`Value\`: numeric value (for booleans, \`>= 0.5\` means \`true\`).
- \`Position\`: normalized \`0.0\` to \`1.0\` travel along the control's taper curve.
- \`String\` & \`Legend\`: Core-formatted display string (e.g. \`"-12.0 dB"\`). Prefer rendering \`Legend\` or \`String\` instead of formatting raw numbers client-side.
- \`Type\` & \`Direction\`: e.g. \`Float\`, \`Integer\`, \`Time\`, \`Boolean\`, \`Text\`, \`Trigger\`, \`Status\` and \`Read/Write\`, \`Read Only\`, \`Write Only\`.
- \`ValueMin\`, \`ValueMax\`, \`StringMin\`, \`StringMax\`, \`Choices\`: bounds and combo selector options.
- Arrays: \`Values[]\`, \`Strings[]\`, \`Positions[]\` for meters, RTA spectra, and response curves.
- Core-pushed UI state: \`Disabled\`, \`Invisible\`, \`Indeterminate\`, \`Color\`, \`CssClass\`. Always honor these flags in the UI.

## 2. The Taper Rule: Bind \`Position\` (0–1) for Faders & Level Knobs
For Q-SYS gain, volume, fader, trim, and crosspoint-level controls, bind and write **\`Position\` (\`0..1\`)** rather than raw \`Value\`. The Q-SYS Core owns the logarithmic/audio dB taper; let the Core convert \`Position\` to \`Value\` and \`Legend\`. Use \`Value\` + \`ValueMin\`/\`ValueMax\` only for genuinely linear controls.

## 3. Dotted, Case-Sensitive, 1-Based Naming Conventions
Q-SYS component Code Names and control names are **case-sensitive** and typically use **dotted, 1-based** names (\`meter.1\`, \`peak.max.2\`, \`load.3\`, \`ch1.mute\`, \`pan.left.tilt.up\`, \`percent.4\`). Never guess control names from memory—discover them with \`qsys_export_control_map\`.

Common Q-SYS block patterns:
- **Gain / Fader**: \`gain\` (Float, \`bindMode: "position"\`), \`mute\` (Boolean toggle), optional \`invert\`, \`bypass\`.
- **Meter**: \`meter.N\`, \`peak.N\`, \`peak.max.N\`, \`rms.N\`, \`rms.max.N\` (Read Only dBFS).
- **Mixer**: input/output \`gain\` + \`mute\`, crosspoints \`crosspoint.<in>.<out>\`.
- **Dynamics** (Compressor / Limiter / Gate): \`threshold\`, \`ratio\`, \`attack\`, \`release\`, gain-reduction meters, \`bypass\`.
- **EQ**: parametric band scalars (\`Frequency\`, \`Gain\`, \`Q\`, \`Type\` per band) or graphic \`gain.N\`; response curves via array controls or client-side biquad math.
- **Router**: \`select.N\` / \`output.N\`.
- **Snapshot Controller (Scenes)**: \`load.N\` / \`save.N\` (Trigger), \`last.N\`, \`match.N\`, \`ramp.time\`, \`load.previous|next\`.
- **PTZ Camera**: \`pan.left|right\`, \`tilt.up|down\`, \`pan.left.tilt.up\`, \`zoom.in|out\`, \`focus.near|far|auto\`, \`preset.home.load\`. Exclude \`jpeg.data\` / camera preview components from general subscriptions unless actively viewing preview.
- **Room Controls**: lighting \`percent.N\` + preset triggers, shades \`toggle.N\` or up/down/stop momentary triads, displays power/input selectors, HVAC setpoints/modes.
- **Status**: \`status\` (0=OK, 1=Compromised, 2=Fault, 3=Not Present, 4=Missing, 5=Initializing).

## 4. Framework-Agnostic Controls Manifest Contract
Keep UI presentation decoupled from Core strings behind a manifest mapping stable logical IDs (by function, not layout position) to discovered Core names:

\`\`\`json
{
  "main.gain":       { "kind": "write",     "archetype": "fader",     "bindMode": "position", "coreComponent": "Main_Gain", "coreControl": "gain" },
  "main.mute":       { "kind": "write",     "archetype": "toggle",    "bindMode": "bool",     "coreComponent": "Main_Gain", "coreControl": "mute" },
  "scene.recall.1":  { "kind": "trigger",   "archetype": "trigger",   "bindMode": "trigger",  "coreComponent": "Room_Snapshots", "coreControl": "load.1" },
  "cam.1.tilt.up":   { "kind": "momentary", "archetype": "momentary", "bindMode": "bool",     "coreComponent": "Cam_1", "coreControl": "tilt.up" }
}
\`\`\`

Validate manifests against the live or emulated Core with \`qsys_validate_manifest\`.
`;

const QSYS_QRWC_WIRING_GUIDE = `# Q-SYS QRWC & Live Control Wiring Guide

## 1. Two-Channel Model (Dev-Time vs. Runtime)
- **Dev-Time Channel (QRC / MCP — TCP port 1710)**: Used by AI agents and tooling to discover components, inspect control types/directions, exercise writes/triggers, and validate manifests. Works against **hardware Cores, V-Cores, AND Q-SYS Designer Emulation**.
- **Runtime Channel (QRWC — WebSocket \`/qrc-public-api/v0\`)**: Used by browser/touch-panel UIs (\`@q-sys/qrwc\`). Requires **hardware Core or V-Core** in Run mode (\`State === "Active"\`)—Emulation does not expose the runtime QRWC WebSocket server.

## 2. Preflight Checklist (Run \`qsys_qrwc_preflight\` First)
1. **Enable WS-beta on the Core**: Core Manager → Network → Services → Management → *Q-SYS Remote WebSocket Control*. Without this, \`/qrc-public-api/v0\` returns HTTP 404.
2. **Component Script Access**: Target components must have a **Code Name** and **Script Access = \`External\` or \`All\`** in Q-SYS Designer. QRWC accesses **Named Components**, not standalone Named Controls.
3. **Active Run Mode on Hardware / V-Core**: Confirm \`StatusGet\` reports \`State = "Active"\` (and check \`IsEmulator\`).
4. **TLS Certificates for \`wss://\`**: HTTPS-served panels must open \`wss://\`, and self-signed Core certs must be **pre-trusted** on client devices (embedded browsers cannot prompt mid-load).
5. **Redundant Cores**: Track \`IsRedundant\` and \`DesignCode\`, and fail over between primary and backup Core IPs when the active engine changes.

## 3. Polling, Keep-Alive & Reconnect Behavior
- **ChangeGroup Polling**: QRWC creates a ChangeGroup and polls \`ChangeGroup.Poll\`. Typical interval is **350 ms (~3 Hz)** down to a **34 ms (~29 Hz)** floor, which also satisfies QRC's **60 s idle keep-alive**.
- **Subscribe via Events**: Bind UI state to control \`update\` events rather than \`setInterval\` read loops. Use \`componentFilter\` to subscribe only to components the UI actually renders.
- **Resilient Reconnect**: Raw \`@q-sys/qrwc\` closes itself permanently on socket disconnect—create a fresh \`WebSocket\` + \`Qrwc\` instance with exponential backoff (e.g. up to 30 s) and re-attach control bindings; gate all reads/writes behind \`isConnected\`.
- **Smooth Meters**: Treat polled meter values as animation targets and smooth at 60 fps using \`requestAnimationFrame\` with frame-rate-independent attack/release ballistics.
- **Text Inputs**: Mirror text locally and write only on explicit Submit (not per keystroke).

## 4. Common Failure Symptoms
| Symptom | Likely Cause | Fix |
|---|---|---|
| HTTP 404 / socket never opens | QRWC service not enabled; wrong host/port | Enable WS-beta in Core Manager; verify network/firewall |
| Connects then drops repeatedly | Missed 60 s keep-alive or Core reboot | Ensure ChangeGroup poll/NoOp runs; reconnect with backoff |
| Component not found | Missing Code Name or Script Access = None/Internal | Set Script Access to External/All; discover with \`qsys_export_control_map\` |
| Works in MCP, fails in browser | Testing runtime QRWC against Emulation | Validate on Emulation via MCP; test runtime QRWC on hardware/V-Core |
| Mixed-content / TLS failure | \`ws://\` from \`https://\` page or untrusted cert | Use \`wss://\` and pre-trust Core certificate on client |

## 5. Hosting Patterns
- **Off-Box Hosting**: Serve the static UI bundle from a web server or panel host and point QRWC at \`ws(s)://<core-host>/qrc-public-api/v0\` (configurable via URL query params like \`?host=\`).
- **Core-Hosted**: Where native Core web hosting does not serve custom apps directly, pair static assets served by an in-design Lua HTTP server (with CORS enabled) with QRWC back to the same Core.
`;

export function registerUiDiscoveryToolsAndResources(
  server: McpServer,
  manager: CoreManager
): void {
  server.tool(
    "qsys_export_control_map",
    "Discover externally accessible Named Components and classify every control into Q-SYS UI archetypes (fader, knob, toggle, momentary, trigger, meter, combo, text, status, array) and recommended bind modes (position vs value vs bool), optionally exporting a starter controls manifest.",
    {
      coreId: coreIdSchema,
      nameFilter: z
        .string()
        .optional()
        .describe("Case-insensitive substring filter on component Name."),
      typeFilter: z
        .string()
        .optional()
        .describe("Case-insensitive substring filter on component Type."),
      includeReadOnly: z
        .boolean()
        .default(true)
        .describe("Include read-only meters, status indicators, and readouts (default true)."),
      excludeCameras: z
        .boolean()
        .default(false)
        .describe("Exclude camera/PTZ components and jpeg.data preview controls to reduce subscription bandwidth."),
      format: z
        .enum(["control_map", "manifest", "both"])
        .default("both")
        .describe("Output format: classified component/control map, starter logical-ID manifest, or both."),
    },
    async ({ coreId, nameFilter, typeFilter, includeReadOnly, excludeCameras, format }) => {
      try {
        const { config, client } = manager.resolveCore(coreId);
        const result = await exportControlMap(client, config.id, {
          nameFilter,
          typeFilter,
          includeReadOnly,
          excludeCameras,
          format,
        });
        return jsonResult(result);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_validate_manifest",
    "Validate a logical-ID UI controls manifest against a connected Q-SYS Core or emulator. Verifies component Script Access visibility, exact case-sensitive control names (with typo suggestions), Direction/Type compatibility, and Position taper binding best practices.",
    {
      coreId: coreIdSchema,
      manifest: z
        .record(
          z.string(),
          z.object({
            kind: z.enum(["read", "write", "trigger", "momentary"]).optional(),
            archetype: z.string().optional(),
            bindMode: z
              .enum(["position", "value", "bool", "string", "array", "trigger"])
              .optional(),
            coreComponent: z.string().nullable(),
            coreControl: z.string().nullable(),
            note: z.string().optional(),
          })
        )
        .describe("Map of logical control ID -> manifest binding entry."),
      strictUnbound: z
        .boolean()
        .default(false)
        .describe("If true, treat null/unbound coreComponent or coreControl entries as validation errors instead of warnings."),
    },
    async ({ coreId, manifest, strictUnbound }) => {
      try {
        const { config, client } = manager.resolveCore(coreId);
        const report = await validateControlsManifest(client, config.id, manifest, {
          strictUnbound,
        });
        return jsonResult(report);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_qrwc_preflight",
    "Run QRWC (Q-SYS Remote WebSocket Control) readiness preflight against a Q-SYS Core: verifies Run mode & Emulator/Redundancy flags, confirms Script Access visibility for required components, and optionally probes ws(s)://<host>/qrc-public-api/v0.",
    {
      coreId: coreIdSchema,
      requiredComponents: z
        .array(z.string())
        .optional()
        .describe("Optional list of component Code Names that must be exposed via Script Access = External/All."),
      probeWebSocket: z
        .boolean()
        .default(true)
        .describe("Attempt an HTTP/HTTPS WebSocket Upgrade handshake to /qrc-public-api/v0."),
      wsScheme: z
        .enum(["ws", "wss"])
        .default("wss")
        .describe("WebSocket URL scheme to probe (default wss)."),
      wsPort: z
        .number()
        .int()
        .min(1)
        .max(65535)
        .optional()
        .describe("Optional WebSocket port (defaults to 443 for wss, 80 for ws)."),
      wsPath: z
        .string()
        .default("/qrc-public-api/v0")
        .describe("QRWC WebSocket path (default /qrc-public-api/v0)."),
      allowSelfSignedTls: z
        .boolean()
        .default(false)
        .describe("Allow self-signed Core TLS certificates during the wss probe."),
      timeoutMs: z
        .number()
        .int()
        .min(250)
        .max(15000)
        .default(3000)
        .describe("Probe timeout in milliseconds (default 3000ms)."),
    },
    async ({
      coreId,
      requiredComponents,
      probeWebSocket,
      wsScheme,
      wsPort,
      wsPath,
      allowSelfSignedTls,
      timeoutMs,
    }) => {
      try {
        const { config, client } = manager.resolveCore(coreId);
        const report = await runQrwcPreflight(client, config.id, config.host, {
          requiredComponents,
          probeWebSocket,
          wsScheme,
          wsPort,
          wsPath,
          allowSelfSignedTls,
          timeoutMs,
        });
        return jsonResult(report);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.resource(
    "qsys-control-archetypes",
    "qsys://docs/control-archetypes",
    {
      description:
        "Q-SYS control state model, Position vs. Value taper rule, dotted 1-based naming conventions, block archetypes, and controls manifest contract.",
      mimeType: "text/markdown",
    },
    async () => ({
      contents: [
        {
          uri: "qsys://docs/control-archetypes",
          mimeType: "text/markdown",
          text: QSYS_CONTROL_ARCHETYPES_GUIDE,
        },
      ],
    })
  );

  server.resource(
    "qsys-qrwc-wiring-guide",
    "qsys://docs/qrwc-wiring-guide",
    {
      description:
        "QRWC preflight checklist, ChangeGroup polling limits, resilient reconnect patterns, meter ballistics, and Core-hosted vs. off-box deployment notes.",
      mimeType: "text/markdown",
    },
    async () => ({
      contents: [
        {
          uri: "qsys://docs/qrwc-wiring-guide",
          mimeType: "text/markdown",
          text: QSYS_QRWC_WIRING_GUIDE,
        },
      ],
    })
  );

  server.prompt(
    "discover_and_wire_qsys_ui",
    "Structured workflow to run QRWC preflight, discover Q-SYS components and control archetypes, and validate a controls manifest before wiring a UI.",
    {
      coreId: z.string().optional().describe("Optional Core ID if multiple Cores are connected."),
      targetScope: z
        .string()
        .optional()
        .describe("Optional component name substring filter for the target room or subsystem."),
      manifestJson: z
        .string()
        .optional()
        .describe("Optional existing controls manifest JSON to validate against the Core."),
    },
    async ({ coreId, targetScope, manifestJson }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: [
              "Wire and verify a Q-SYS UI controls manifest using grounded Core discovery (never guess component or control names):",
              coreId ? `Target Core ID: "${coreId}".` : "Check connected Cores with `qsys_list_cores` first.",
              targetScope ? `Scope filter: "${targetScope}".` : "Scope: all scriptable components.",
              "",
              "Follow these steps in order:",
              "1. Read `qsys://docs/control-archetypes` and `qsys://docs/qrwc-wiring-guide` for Q-SYS binding rules (notably `Position` 0–1 for tapered faders and QRWC hardware vs. Emulation limits).",
              "2. Run `qsys_qrwc_preflight` to verify Core Run mode, Script Access visibility, and QRWC WebSocket readiness.",
              "3. Call `qsys_export_control_map` (with `excludeCameras: true` unless camera preview payloads are needed) to retrieve exact case-sensitive component/control names and inferred archetypes.",
              "4. Map logical UI IDs to the discovered `coreComponent` and `coreControl` names, honoring `bindMode: \"position\"` for tapered gain/fader controls.",
              "5. Call `qsys_validate_manifest` against the Core to catch missing components, case mismatches, direction conflicts, or taper binding warnings.",
              "6. Confirm live behavior on non-destructive controls by reading/writing with `qsys_get_component` / `qsys_set_component` (and remember runtime QRWC sockets require hardware Core or V-Core).",
              ...(manifestJson
                ? ["", "--- EXISTING MANIFEST JSON ---", manifestJson]
                : []),
            ].join("\n"),
          },
        },
      ],
    })
  );
}
