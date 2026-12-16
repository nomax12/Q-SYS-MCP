import fs from "node:fs";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CoreManager } from "../qrc/manager.js";
import { generateQplug, validateQplug } from "../plugins/qplugGenerator.js";
import { fetchDeviceDocs, testDeviceProtocol } from "../plugins/protocolTester.js";
import { generateDynamicHostQplug, manageDynamicDevice } from "../plugins/dynamicHost.js";

const QSYS_PLUGIN_GUIDE = `# Q-SYS .qplug Authoring Guide (for AI Agents)

When a user provides protocol documentation for a third-party AV device (display, projector, switcher, DSP, amplifier, camera, lighting controller, etc.), follow this workflow:

1. **Fetch & Extract Transport Details** (use \`qsys_fetch_device_docs\` if given a URL or file path):
   - Protocol: \`tcp\`, \`udp\`, \`http\`, or \`serial\` (RS-232)
   - Default TCP/UDP/HTTP port (or serial baud rate)
   - Line ending (\`\\r\\n\`, \`\\r\`, \`\\n\`, or none)
   - Authentication (none, Bearer token, Basic auth, API key header)
   - Recommended polling/heartbeat interval

2. **Test Live Against Hardware** (optional, recommended when device is on LAN):
   - Call \`qsys_test_device_protocol\` to send documented commands directly to the device and verify your Lua \`responsePattern\` captures real replies.

3. **Generate & Validate (or Deploy Live)**:
   - Call \`qsys_generate_qplug\` to produce a standalone \`.qplug\` file (validated automatically).
   - OR if the Core already runs the companion \`MCP_Dynamic_Host\` plugin (generated via \`qsys_generate_dynamic_host_qplug\`), call \`qsys_dynamic_device_manage\` to add and control the device **live** without redeploying the \`.qsys\` design!
`;

export function registerPluginToolsAndResources(server: McpServer, manager: CoreManager): void {
  // --- .qplug Generator Tool ---
  server.tool(
    "qsys_generate_qplug",
    "Generate a complete, validated Q-SYS .qplug Lua plugin file from structured third-party device protocol specifications (TCP, UDP, HTTP/REST, or Serial/RS-232). Optionally writes the .qplug file to disk.",
    {
      manufacturer: z.string().describe("Device manufacturer (e.g. 'Sony', 'Extron', 'LG', 'Shure')."),
      model: z.string().describe("Device model name (e.g. 'BRAVIA_Pro', 'DTP_CrossPoint')."),
      pluginName: z.string().optional().describe("Optional Q-SYS menu path like 'Manufacturer~Model'."),
      version: z.string().default("1.0.0.0").describe("4-part Q-SYS plugin version (e.g. '1.0.0.0')."),
      author: z.string().optional(),
      description: z.string().optional(),
      protocol: z.enum(["tcp", "udp", "http", "serial"]).describe("Device control transport protocol."),
      defaultHost: z.string().optional().describe("Default IP address for TCP/UDP/HTTP."),
      defaultPort: z.number().int().min(1).max(65535).optional().describe("Default network port."),
      lineEnding: z.enum(["\\r\\n", "\\r", "\\n", ""]).optional().describe("Command delimiter for TCP/UDP/Serial."),
      pollIntervalSec: z.number().int().min(1).max(300).optional().describe("Heartbeat/polling interval in seconds."),
      baudRate: z.number().int().optional().describe("Serial baud rate (e.g. 9600, 115200)."),
      httpScheme: z.enum(["http", "https"]).optional(),
      httpAuthType: z.enum(["none", "bearer", "basic", "api_key_header"]).optional(),
      httpApiKeyHeader: z.string().optional(),
      controls: z
        .array(
          z.object({
            name: z.string().describe("Control code name (e.g. 'Power', 'Volume', 'InputHDMI1')."),
            label: z.string().optional().describe("Human-friendly UI label."),
            controlType: z.enum(["Button", "Knob", "Text", "Indicator"]),
            buttonType: z.enum(["Toggle", "Trigger", "Momentary"]).optional(),
            controlUnit: z.enum(["dB", "Percent", "Integer", "Float", "Hz"]).optional(),
            min: z.number().optional(),
            max: z.number().optional(),
            commandOn: z.string().optional().describe("Command sent when Button turns ON / Trigger fires."),
            commandOff: z.string().optional().describe("Command sent when Toggle Button turns OFF."),
            commandTemplate: z.string().optional().describe("Command template with {{value}} placeholder."),
            httpMethod: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional(),
            httpPath: z.string().optional(),
            httpBodyTemplate: z.string().optional(),
            pollCommand: z.string().optional().describe("Command/path sent on poll interval to query state."),
            responsePattern: z.string().optional().describe("Lua pattern with capture group to parse feedback."),
          })
        )
        .min(1),
      outputPath: z
        .string()
        .optional()
        .describe("Optional file path to save the generated .qplug file on disk."),
    },
    async (args) => {
      try {
        const { outputPath, ...spec } = args;
        const generated = generateQplug(spec);
        const validation = validateQplug(generated.source);

        let savedTo: string | undefined;
        if (outputPath) {
          const resolved = path.resolve(outputPath);
          fs.mkdirSync(path.dirname(resolved), { recursive: true });
          fs.writeFileSync(resolved, generated.source, "utf8");
          savedTo = resolved;
        }

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  filename: generated.filename,
                  pluginId: generated.pluginId,
                  savedTo,
                  validation,
                  installInstructions:
                    "Copy the .qplug file into Documents/QSC/Q-Sys Designer/Plugins/, restart or refresh Q-SYS Designer, drag the plugin into your schematic, set Code Name + Script Access = External/All, and push to the Core.",
                  source: generated.source,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        };
      }
    }
  );

  // --- .qplug Validator Tool ---
  server.tool(
    "qsys_validate_qplug",
    "Validate a Q-SYS .qplug Lua plugin (either raw Lua source or a file path) for required Q-SYS callbacks, Lua block balance, and sandbox safety.",
    {
      source: z.string().optional().describe("Raw .qplug Lua source code."),
      filePath: z.string().optional().describe("Path to an existing .qplug file on disk."),
    },
    async ({ source, filePath }) => {
      try {
        let code = source;
        if (!code && filePath) {
          code = fs.readFileSync(path.resolve(filePath), "utf8");
        }
        if (!code) {
          throw new Error("Provide either `source` or `filePath`.");
        }
        const result = validateQplug(code);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        };
      }
    }
  );

  // --- MCP Resource: Q-SYS Plugin Authoring Guide ---
  server.resource(
    "qsys-plugin-guide",
    "qsys://docs/plugin-authoring-guide",
    {
      description: "Q-SYS .qplug Lua plugin authoring reference and workflow for converting vendor API docs into Q-SYS plugins.",
      mimeType: "text/markdown",
    },
    async () => ({
      contents: [
        {
          uri: "qsys://docs/plugin-authoring-guide",
          mimeType: "text/markdown",
          text: QSYS_PLUGIN_GUIDE,
        },
      ],
    })
  );

  // --- MCP Prompt: Guided Troubleshooting ---
  server.prompt(
    "troubleshoot_qsys_system",
    "Run a structured Q-SYS troubleshooting workflow to identify and safely resolve AV issues reported by a user.",
    {
      symptom: z.string().describe("What the user is experiencing (e.g., 'No audio in Conference Room A', 'Amp fault LED is red')."),
      coreId: z.string().optional().describe("Optional Core ID if multiple Cores are connected."),
    },
    async ({ symptom, coreId }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: [
              `A user reported a Q-SYS AV issue: "${symptom}".`,
              coreId ? `Target Core ID: "${coreId}".` : "Check connected Cores with `qsys_list_cores` first.",
              "",
              "Follow this safe Q-SYS troubleshooting workflow:",
              "1. Call `qsys_diagnose_system` to get the Core EngineStatus, all component health states, and automated diagnostic findings.",
              "2. Drill into any relevant or faulted components using `qsys_get_component_controls`.",
              "3. Before modifying any audio gain/mute/routing, check current levels so you never unmute a dangerously hot channel.",
              "4. If a safe remediation exists (e.g., waking an amplifier from Standby, unmuting a muted output at safe gain, reducing a clipping input, or recalling a known-good Snapshot), apply it with `qsys_set_component` / `qsys_load_snapshot`.",
              "5. Re-run `qsys_get_system_health` or read the component controls to verify the issue is resolved, and report what you found and changed (or what physical/network check is needed).",
            ].join("\n"),
          },
        },
      ],
    })
  );

  // --- MCP Prompt: Create Plugin from Docs ---
  server.prompt(
    "create_qsys_plugin_from_docs",
    "Convert third-party AV device protocol documentation into a validated Q-SYS .qplug Lua plugin.",
    {
      deviceName: z.string().describe("Manufacturer and model of the device."),
      documentation: z.string().describe("Pasted API / RS-232 / TCP / HTTP protocol documentation for the device."),
    },
    async ({ deviceName, documentation }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: [
              `Build a Q-SYS .qplug plugin for: ${deviceName}`,
              "",
              "Read the `qsys://docs/plugin-authoring-guide` resource first, then parse the documentation below and call `qsys_generate_qplug` with all relevant controls, polling commands, and Lua response patterns.",
              "",
              "--- DEVICE DOCUMENTATION ---",
              documentation,
            ].join("\n"),
          },
        },
      ],
    })
  );

  // --- Live Device Protocol Tester ---
  server.tool(
    "qsys_test_device_protocol",
    "Open a live TCP, UDP, or HTTP/HTTPS connection directly to a third-party AV device on the LAN, send documented commands, and test Lua responsePatterns against real hardware replies before deploying a .qplug.",
    {
      protocol: z.enum(["tcp", "udp", "http", "https"]).describe("Device transport protocol."),
      host: z.string().describe("Target device IP address or hostname."),
      port: z.number().int().min(1).max(65535).describe("Target device port."),
      lineEnding: z.enum(["\\r\\n", "\\r", "\\n", ""]).optional().describe("Line ending for TCP/UDP commands."),
      timeoutMs: z.number().int().min(200).max(15000).default(3000),
      headers: z.record(z.string()).optional().describe("Optional HTTP headers (e.g. Authorization)."),
      commands: z
        .array(
          z.object({
            name: z.string().describe("Label for this test command (e.g. 'QueryPower')."),
            command: z.string().optional().describe("Raw command string for TCP/UDP."),
            httpMethod: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional(),
            httpPath: z.string().optional(),
            httpBody: z.string().optional(),
            responsePattern: z.string().optional().describe("Optional Lua string.match pattern to verify against the response."),
          })
        )
        .min(1),
    },
    async (args) => {
      try {
        const report = await testDeviceProtocol(args);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(report, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        };
      }
    }
  );

  // --- Vendor Documentation Fetcher ---
  server.tool(
    "qsys_fetch_device_docs",
    "Fetch third-party AV device protocol documentation from a URL (HTML cleaned to plain text) or local file path so an agent can extract commands and generate a .qplug.",
    {
      url: z.string().optional().describe("HTTP/HTTPS URL of the vendor API documentation."),
      filePath: z.string().optional().describe("Local file path (.md, .txt, .json, .html) containing protocol docs."),
      maxChars: z.number().int().min(500).max(100000).default(30000),
    },
    async (args) => {
      try {
        const doc = await fetchDeviceDocs(args);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(doc, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        };
      }
    }
  );

  // --- Companion Dynamic Device Host .qplug Generator ---
  server.tool(
    "qsys_generate_dynamic_host_qplug",
    "Generate the reusable Q-SYS Companion 'Dynamic Device Host' .qplug plugin. Drop it into Q-SYS Designer once (Code Name = 'MCP_Dynamic_Host', Script Access = External/All) so q-sys-mcp can register and control new third-party IP devices live without redeploying the .qsys design.",
    {
      version: z.string().default("1.0.0.0"),
      outputPath: z.string().optional().describe("Optional path to save QSYS_MCP_Dynamic_Device_Host.qplug on disk."),
    },
    async ({ version, outputPath }) => {
      try {
        const generated = generateDynamicHostQplug({ version });
        const validation = validateQplug(generated.source);
        let savedTo: string | undefined;
        if (outputPath) {
          const resolved = path.resolve(outputPath);
          fs.mkdirSync(path.dirname(resolved), { recursive: true });
          fs.writeFileSync(resolved, generated.source, "utf8");
          savedTo = resolved;
        }
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ ...generated, savedTo, validation }, null, 2),
            },
          ],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        };
      }
    }
  );

  // --- Live Dynamic Device Host Manager ---
  server.tool(
    "qsys_dynamic_device_manage",
    "Add, update, remove, inspect, or send commands to third-party IP devices hosted live inside the companion MCP_Dynamic_Host plugin on a Q-SYS Core.",
    {
      coreId: z.string().optional().describe("ID of the connected Core (optional if only one Core is connected)."),
      hostComponentName: z.string().default("MCP_Dynamic_Host").describe("Code Name of the Dynamic Device Host plugin in the running design."),
      action: z.enum(["list", "upsert", "remove", "send_command", "get_statuses"]),
      device: z
        .object({
          id: z.string(),
          name: z.string(),
          protocol: z.enum(["tcp", "udp", "http"]),
          host: z.string(),
          port: z.number().int().min(1).max(65535),
          lineEnding: z.enum(["\\r\\n", "\\r", "\\n", ""]).optional(),
          pollCommand: z.string().optional(),
          pollIntervalSec: z.number().int().min(1).max(300).optional(),
          commands: z.record(z.string()).optional(),
        })
        .optional(),
      deviceId: z.string().optional().describe("Device ID for remove or send_command."),
      command: z.string().optional().describe("Command payload for send_command."),
      httpMethod: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional(),
      httpPath: z.string().optional(),
    },
    async (args) => {
      try {
        const result = await manageDynamicDevice(manager, args);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        };
      }
    }
  );
}
