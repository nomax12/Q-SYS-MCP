# Q-SYS MCP Server — Architecture & Roadmap

An MCP (Model Context Protocol) server that lets AI agents **monitor**, **diagnose & resolve issues on**, and **build device integrations (`.qplug`) for** Q-SYS Core processors — supporting **multiple Cores** over both **stdio** and **Streamable HTTP** transports.

---

## Architecture Overview

```
┌───────────────────────────┐
│  AI Agent / MCP Client    │  (Claude, Cursor, Antigravity, Custom Agent)
└─────────────┬─────────────┘
              │ MCP (stdio or Streamable HTTP)
┌─────────────▼─────────────────────────────────────────────────┐
│                     Q-SYS MCP Server                          │
│  ┌──────────────────┐  ┌──────────────────┐  ┌─────────────┐  │
│  │ Monitoring &     │  │ Diagnostics &    │  │ .qplug Gen  │  │
│  │ Control Tools    │  │ Remediation      │  │ & Validator │  │
│  └────────┬─────────┘  └────────┬─────────┘  └──────┬──────┘  │
│           │                     │                   │         │
│  ┌────────▼─────────────────────▼─────────┐  ┌──────▼──────┐  │
│  │     Multi-Core Connection Manager      │  │ Q-SYS Lua   │  │
│  │  • QRC TCP/1710 (JSON-RPC 2.0 + \0)    │  │ Templates & │  │
│  │  • Auto NoOp keep-alive (<60s)         │  │ Reference   │  │
│  │  • Unsolicited EngineStatus listener   │  └─────────────┘  │
│  │  • ChangeGroup state cache             │                   │
│  └────────┬───────────────────────────────┘                   │
└───────────┼───────────────────────────────────────────────────┘
            │ TCP 1710 (QRC)   [Phase 2: HTTPS /api/v0 + UDP QDP]
┌───────────▼──────────┐   ┌───────────────────────┐
│  Q-SYS Core #1       │   │  Q-SYS Core #2 /      │
│  (or Designer Emul.) │   │  Designer Emulator    │
└──────────────────────┘   └───────────────────────┘
```

### Important Q-SYS Platform Notes
- **Script Access**: For a component to be visible to QRC (`Component.GetComponents`), its **Code Name** must be set and **Script Access** must be set to `External` or `All` in Q-SYS Designer.
- **Adding Devices**: Q-SYS Cores do not expose a live API to inject new hardware into a running `.qsys` file over QRC. Instead, third-party devices are added via **`.qplug` Lua plugins** (Phase 1) or a reusable **Companion Dynamic Device Host** plugin (Phase 3).

---

## Roadmap

### Phase 1 — Core Foundation, Monitoring, Diagnostics & `.qplug` Authoring *(Implemented)*
- [x] **Multi-Core QRC Client (TCP/1710)**
  - Null-terminated JSON-RPC 2.0 framing, `Logon` auth, automatic `NoOp` keep-alive (30s interval to prevent QRC's 60s idle disconnect), reconnect handling, and unsolicited `EngineStatus` tracking.
  - Supports multiple named Cores simultaneously via config file (`QSYS_CORES_CONFIG`), environment variables, or runtime `qsys_connect`.
- [x] **System & Device Status Monitoring**
  - `qsys_status` / `qsys_list_cores` — Core platform, design name, redundancy state (Active/Standby), emulator flag, and live status code.
  - `qsys_list_components` — Discover all externally accessible Named Components with filtering by name/type.
  - `qsys_get_component_controls` / `qsys_get_component` / `qsys_get_control` — Read values, strings, positions, and ranges.
  - `qsys_get_system_health` — Aggregates status across every component in the design, automatically detecting Q-SYS status controls (`OK`, `Compromised`, `Fault`, `Not Present`, `Missing`, `Initializing`) plus common fault indicators (mute, clip, thermal, offline).
  - ChangeGroups (`qsys_change_group_*`) — Subscribe to Named Controls or Component Controls and poll diffs efficiently.
- [x] **Agent-Driven Issue Diagnostics & Resolution**
  - `qsys_diagnose_system` — Automated triage engine that inspects Core + component health, classifies severities, surfaces probable root causes (network/PoE/QDP loss, gain/mute/clip, standby failover, plugin socket disconnect), and recommends specific remediation steps.
  - Safe write tools (`qsys_set_control`, `qsys_set_component`, `qsys_load_snapshot`, `qsys_save_snapshot`) with optional safety guardrails (read-only mode, max gain ceiling).
  - Built-in **MCP Prompts** (`troubleshoot_qsys_system`, `create_qsys_plugin_from_docs`) so any agent follows Q-SYS best practices out of the box.
- [x] **Add & Configure Devices from Documentation (`.qplug` Generator)**
  - `qsys_generate_qplug` — Generates a complete, ready-to-install `.qplug` Lua plugin from structured device protocol specs (TCP, UDP, HTTP/REST, Serial/RS-232) including `PluginInfo`, `Properties`, `Controls`, `GetControlLayout`, polling/heartbeat, reconnect backoff, and Q-SYS Status LED reporting.
  - `qsys_validate_qplug` — Static analyzer that validates `.qplug` structure, required callbacks, UUID/version format, Lua block balance, and common Q-SYS pitfalls.
  - `qsys_plugin_guide` MCP Resource — Concise Q-SYS Lua & `.qplug` authoring reference for agents reading vendor API docs.
- [x] **Dual Transport & Offline Testing**
  - `stdio` transport (Claude Desktop, Cursor, Antigravity) and Streamable HTTP transport (`--http`, LAN/Docker/remote agents).
  - Built-in **Mock Q-SYS Core QRC Server** with realistic AV devices and injectable faults for full offline testing before hardware arrives.
- [x] **UI Surface Discovery, Manifest Validation & QRWC Preflight**
  - `qsys_export_control_map` — Classifies scriptable component controls into Q-SYS archetypes (`fader`, `knob`, `toggle`, `momentary`, `trigger`, `meter`, `combo`, `text`, `status`, `array`) and recommended bind modes (`position` vs `value`/`bool`/`string`), exporting a control map or starter logical-ID manifest.
  - `qsys_validate_manifest` & `qsys_qrwc_preflight` — Validates manifests against live or emulated Cores (catching missing components, case mismatches, direction conflicts, and taper warnings) and checks QRWC readiness (`StatusGet`, `IsEmulator`, `Script Access`, and `/qrc-public-api/v0` WebSocket probe).
  - Built-in resources (`qsys://docs/control-archetypes`, `qsys://docs/qrwc-wiring-guide`) and prompt (`discover_and_wire_qsys_ui`) for organization- and framework-agnostic UI wiring.

---

### Phase 2 — Core Manager REST API & LAN Discovery
- [x] **Core Manager HTTPS Client (`/api/v0/cores/self/...`)** *(Implemented)*
  - Bearer token authentication (`POST /api/v0/logon`) with auto-refresh and self-signed TLS cert handling.
  - Core identification LED toggle (`id_mode`) to physically locate a Core in a rack.
  - Network interface inspection (LAN A/B IP, subnet, gateway, DHCP/static, DNS, hostname).
  - Media Resources & Media Playlists CRUD (`/media` listing, folder creation, deletion, and playlist management).
- [x] **QDP (Q-SYS Discovery Protocol) Multicast Scanner** *(Implemented)*
  - Listens for UDP multicast QDP packets (`224.0.23.175:2467`) on the local LAN to discover Cores and Q-SYS peripherals before they are assigned to a design.
  - Cross-references QDP beacons against `Missing` inventory items to flag hostname typos, IP/subnet conflicts, and powered-off hardware.
- [ ] **Dante, AES67 & Camera AV Network Discovery** *(Moved to [`nomax12/av-network-mcp`](https://github.com/nomax12/av-network-mcp))* — mDNS (`224.0.0.251:5353`), AES67 SAP (`239.255.255.255:9875`), WS-Discovery (`239.255.255.250:3702`), and unified AV topology scanning (`avnet_discover`) are tracked in the companion `av-network-mcp` repository.
- [ ] **Core Event Log Ingestion & Correlation**
  - Pull Core event logs and correlate intermittent faults (e.g., PoE brownouts on NV-32-H, PTPv2 clock master changes, Dante/AES67 dropouts).

---

### Phase 3 — Live Dynamic Device Host, Signal Diagnostics & Safety Rollback
- [ ] **Companion "Dynamic Device Host" `.qplug` on Core**
  - A single reusable Lua plugin dropped into a Q-SYS design once that exposes a control/JSON bridge, allowing the MCP server to dynamically register, configure, poll, and control new IP/serial devices *at runtime* without reopening Q-SYS Designer.
- [x] **Self-Healing Engine, Room Readiness & Rollback** *(Implemented)*
  - `qsys_self_heal` (dry-run preview + live execution with verification), `qsys_room_readiness_check` (pre-meeting/daily sweep + optional snapshot recall), and `qsys_rollback` (1-click rollback by `batchId`, `auditId`, or last N writes).
- [x] **Audio Signal-Path & Metering Diagnostics** *(Implemented)*
  - `qsys_trace_signal_path` samples meters, gain, mute, standby, and status via temporary ChangeGroups to pinpoint exactly where audio drops.
- [x] **Guided Minimal-GUI Setup & Automated Commissioning** *(Implemented)*
  - `qsys_generate_setup_guide` turns discovered network devices (QDP / AV LAN scan) and a room profile into a minimal step-by-step Q-SYS Designer GUI checklist (Inventory names, DSP skeleton blocks, pin wiring, Code Names, `Script Access: External`, and `.qplug`/Dynamic Device Host placement) plus a machine-readable component contract.
  - `qsys_verify_skeleton` diffs the live running Core against the expected skeleton contract after **Save to Core & Run**, catching missing components, forgotten `Script Access` flags, name typos, and faulted Inventory devices.
  - `qsys_commission_skeleton` applies baseline gain/mute/routing/snapshot commissioning settings (with `dryRun` preview, `maxGainDb` ceiling, and full audit-log rollback support) so the engineer only touches Designer once.
  - Built-in **`guided_system_setup`** MCP Prompt orchestrating the end-to-end discover → guide → verify → commission flow.
- [ ] **PARAPI (PA / Paging Remote API)**
  - Support `PA.PageSubmit`, `PA.ZoneStatusConfigure`, and zone/tag/priority inspection for paging systems.

---

### Phase 4 — Fleet Scale, Deployment, Guardrails & Ecosystem Bridges
- [ ] **NETGEAR Align Controller (GB406) & Docker On-Prem Deployment** *(Planned)*
  - Package `q-sys-mcp` as a lightweight Docker container (`Dockerfile` + `docker-compose.yml` with `network_mode: host` for QDP multicast UDP `2467`, QRC TCP `1710`, and Core Manager HTTPS `443`) running in Streamable HTTP mode (`--http --host 0.0.0.0 --port 3171`).
  - Target host: **NETGEAR Align Controller (GB406)** (Ubuntu + Docker AV rack appliance already on the client's AV-over-IP VLAN) or any Linux/Docker mini-PC.
  - Add optional `MCP_AUTH_TOKEN` Bearer auth on `/mcp` so remote/cloud agents can connect securely over Tailscale, WireGuard, Cloudflare Tunnel, or client VPN.
  - Note: verify third-party Docker container support on the target GB406 firmware before deploying.
- [ ] **Q-SYS Reflect Cloud API Integration**
  - Cloud fleet-monitoring adapter for multi-site Core/peripheral inventory, alerts, event logs, and firmware visibility when no local host is on-site (note: Reflect does not replace local QRC for real-time DSP control, self-healing, or meter tracing).
- [ ] **Policy Engine & Guardrails**
  - Per-Core policy profiles: `read_only`, `safe_remediation` (max gain dB cap, protected component denylist), and `full_control`.
  - Audit log of every control write made by an agent (who/what changed, old value → new value, timestamp).
- [ ] **Proactive Alerting & Smart Home / IT Ops Bridges**
  - Webhook / Slack / Home Assistant / ServiceNow notifications triggered by unsolicited QRC `EngineStatus` or ChangeGroup fault transitions.
- [ ] **Offline `.qsys` Design Inspector**
  - Inspect `.qsys` design files to audit which components are missing `Script Access: External/All`, map signal routing, and auto-generate room AV documentation.
