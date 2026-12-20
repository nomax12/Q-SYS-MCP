# Q-SYS MCP Server (`q-sys-mcp`)

A Model Context Protocol (MCP) server for **Q-SYS Core** processors that enables AI agents to:
- **Monitor** Core engine status and every device/component across one or multiple Q-SYS Cores
- **Diagnose & Resolve Issues** automatically using Q-SYS-aware health heuristics, safe control writes, snapshots, and write audit trails
- **Add & Configure Third-Party Devices from Documentation** by generating and validating ready-to-install Q-SYS **`.qplug` Lua plugins** (TCP, UDP, HTTP/REST, Serial/RS-232)

See [`ROADMAP.md`](./ROADMAP.md) for the full architecture and upcoming phases (Core Manager REST API, QDP LAN discovery, Companion Dynamic Device Host, PARAPI, and Reflect).

**Companion repo:** AV *network* tooling (Dante routing and diagnostics, AES67/PTP, multicast/IGMP, NETGEAR AV switches) lives in [`nomax12/av-network-mcp`](https://github.com/nomax12/av-network-mcp). Run both MCP servers side by side; this server stays focused on Q-SYS Cores. See that repo's `docs/MIGRATION.md` for what moved.

**Support gateway:** to give clients agentic support from a helpdesk or support portal, put [`nomax12/qsys-support-gateway`](https://github.com/nomax12/qsys-support-gateway) in front of this server. The gateway signs callers in, maps each ticket's organization to its Core, enforces permission tiers and approvals, and audits every call. A support agent talks only to the gateway, never to this server directly.

---

## Quick Start

```bash
npm install
npm run build
npm test
```

### 1. Prepare Your Q-SYS Design (One-Time Setup)
In **Q-SYS Designer**:
1. Give any component you want the agent to monitor/control a **Code Name**.
2. Set its **Script Access** property to **`External`** or **`All`**.
3. Ensure **External Control Protocol (QRC)** is enabled on port `1710` in Core Manager → Network → Services.

### 2. Connect via `stdio` (Claude Desktop / Cursor / Antigravity)

```json
{
  "mcpServers": {
    "q-sys": {
      "command": "node",
      "args": ["/path/to/Q-SYS-MCP/dist/index.js"],
      "env": {
        "QSYS_HOST": "192.168.1.50",
        "QSYS_PORT": "1710",
        "QSYS_USERNAME": "",
        "QSYS_PASSWORD": "",
        "QSYS_MAX_GAIN_DB": "10"
      }
    }
  }
}
```

For **multiple Cores**, copy `cores.example.json` to `cores.json` and set `QSYS_CORES_CONFIG=/path/to/cores.json` (or call `qsys_connect` dynamically at runtime).

### 3. Or Run over Streamable HTTP (LAN / Docker / Remote Agents)

```bash
npm run start:http
# Listening on http://127.0.0.1:3171/mcp (and GET /health)
# Customize with --host 0.0.0.0 --port 3171
```

### 4. Test Offline with the Built-In Mock Core

```bash
npm run mock-core
# Starts a simulated Core 110f on 127.0.0.1:1710 with realistic AV devices & faults
```

---

## Available MCP Tools

| Category | Tools |
|---|---|
| **Fleet & Connection** | `qsys_connect`, `qsys_disconnect`, `qsys_list_cores` |
| **Monitoring & Status** | `qsys_status`, `qsys_list_components`, `qsys_get_component_controls`, `qsys_get_component`, `qsys_get_control`, `qsys_get_system_health` |
| **Diagnostics & Remediation** | `qsys_diagnose_system`, `qsys_set_control`, `qsys_set_component`, `qsys_trigger_control`, `qsys_load_snapshot`, `qsys_save_snapshot`, `qsys_get_audit_log` |
| **Self-Healing & Readiness** | `qsys_self_heal`, `qsys_rollback`, `qsys_trace_signal_path`, `qsys_room_readiness_check` |
| **Core Manager & LAN Discovery** | `qsys_core_info`, `qsys_set_id_mode`, `qsys_get_network_config`, `qsys_list_media`, `qsys_manage_media`, `qsys_manage_playlists`, `qsys_discover_lan_devices` |
| **Live Watching** | `qsys_change_group_add_controls`, `qsys_change_group_add_component`, `qsys_change_group_poll`, `qsys_change_group_clear`, `qsys_change_group_destroy` |
| **Guided Setup & Commissioning** | `qsys_generate_setup_guide`, `qsys_verify_skeleton`, `qsys_commission_skeleton` |
| **Device Plugins (`.qplug`)** | `qsys_generate_qplug`, `qsys_validate_qplug` |
| **UI Discovery & Wiring** | `qsys_export_control_map`, `qsys_validate_manifest`, `qsys_qrwc_preflight` |

### Prompts & Resources
- Prompt **`troubleshoot_qsys_system`** — Safe, step-by-step Q-SYS issue triage & resolution playbook.
- Prompt **`create_qsys_plugin_from_docs`** — Turns pasted vendor protocol docs into a validated `.qplug` plugin.
- Prompt **`guided_system_setup`** — Minimal-GUI Designer skeleton guide + automated verification & commissioning playbook.
- Prompt **`discover_and_wire_qsys_ui`** — Runs QRWC preflight, exports typed control maps, and validates UI manifests.
- Resource **`qsys://docs/plugin-authoring-guide`** — Q-SYS Lua & `.qplug` reference for agents.
- Resource **`qsys://docs/control-archetypes`** — Q-SYS control state model, `Position` taper rule, archetypes, and manifest contract.
- Resource **`qsys://docs/qrwc-wiring-guide`** — QRWC preflight checklist, ChangeGroup polling limits, reconnects, and hosting notes.

### QDP LAN Discovery Deployment Notes
- **Multi-NIC hosts**: Pass `interfaceAddress` (your AV/Q-LAN NIC IP) to `qsys_discover_lan_devices` so multicast joins the right interface.
- **Docker**: UDP multicast reception requires `network_mode: host`.
- **Same host as Q-SYS Designer**: Binding UDP port `2467` alongside Q-SYS Designer can conflict or split packets on Windows; Linux handles `reuseAddr` more cleanly.

---

## Q-SYS agentic suite

Four repos that together give AI agents the tools to build, manage and support a Q-SYS environment. They share the GitHub topic [`qsys-agentic-suite`](https://github.com/topics/qsys-agentic-suite).

| Repo | What it does |
|---|---|
| [`Q-SYS-MCP`](https://github.com/nomax12/Q-SYS-MCP) | MCP server for Q-SYS Cores: monitoring, diagnosis, safe remediation with rollback, and `.qplug` plugin authoring |
| [`av-network-mcp`](https://github.com/nomax12/av-network-mcp) | MCP server for the AV network: Dante, AES67/PTP, multicast/IGMP and NETGEAR AV switches |
| [`qsys-support-gateway`](https://github.com/nomax12/qsys-support-gateway) | Multi-tenant gateway for agentic helpdesk support (Freshservice first): sign-in, tenant mapping, permission tiers, approvals and audit |
| [`Q-SYS-Plugins`](https://github.com/nomax12/Q-SYS-Plugins) | Q-SYS Designer `.qplug` plugins for third-party devices, and the planned gateway connector plugin |

## License

[MIT](./LICENSE) © 2026 Noah Maxwell
