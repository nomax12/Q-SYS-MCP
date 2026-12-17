import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { NetaudioClient } from "../dante/netaudioClient.js";

const ExpectedRouteSchema = z.object({
  txDevice: z.string().describe("Source Dante transmitter device name (e.g. 'GEM-ATND1061')."),
  txChannel: z
    .union([z.string(), z.number().int().min(1)])
    .describe("TX channel name (e.g. 'CH 1') or 1-based channel number."),
  rxDevice: z.string().describe("Destination Dante receiver device name (e.g. 'GEM-Core')."),
  rxChannel: z
    .union([z.string(), z.number().int().min(1)])
    .describe("RX channel name (e.g. 'AEC Ref In') or 1-based channel number."),
  isQsysSoftwareDanteRx: z
    .boolean()
    .optional()
    .describe("Set true when rxDevice is a Q-SYS Core Software Dante RX block (subscribed over QRC)."),
  qsysComponentName: z
    .string()
    .optional()
    .describe("Q-SYS Named Component Code Name for Software Dante RX (e.g. 'Software_Dante_RX_Software-Dante-RX-1')."),
});

export function registerDanteTools(server: McpServer, client = new NetaudioClient()): void {
  server.tool(
    "dante_list_devices",
    "Discover Dante audio devices on the local LAN via netaudio (name, IP, MAC, manufacturer/model, TX/RX counts, sample rate, latency, PTP clock role).",
    {
      nameFilter: z
        .string()
        .optional()
        .describe("Optional glob/substring filter for Dante device name."),
    },
    async ({ nameFilter }) => {
      try {
        const devices = await client.listDevices(nameFilter);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ count: devices.length, devices }, null, 2),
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

  server.tool(
    "dante_list_channels",
    "List Dante TX and RX channels for discovered devices on the LAN.",
    {
      nameFilter: z
        .string()
        .optional()
        .describe("Optional device name filter (e.g. 'GEM-ATND1061')."),
    },
    async ({ nameFilter }) => {
      try {
        const devices = await client.listDevices(nameFilter);
        const channels = devices.map((d) => ({
          device: d.name,
          ip: d.ip,
          txChannels: d.txChannels,
          rxChannels: d.rxChannels,
        }));
        return {
          content: [{ type: "text" as const, text: JSON.stringify({ count: channels.length, channels }, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }],
        };
      }
    }
  );

  server.tool(
    "dante_list_subscriptions",
    "List active Dante audio subscriptions (TX -> RX crosspoints) and their connection/unicast/multicast health.",
    {
      deviceName: z
        .string()
        .optional()
        .describe("Optional RX device name filter (e.g. 'GEM-Core' or 'GEM-ATND1061')."),
    },
    async ({ deviceName }) => {
      try {
        const subscriptions = await client.listSubscriptions(deviceName);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({ count: subscriptions.length, subscriptions }, null, 2),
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

  server.tool(
    "dante_set_subscription",
    "Add or remove a Dante audio crosspoint via netaudio (for third-party Dante RX devices; for Q-SYS Software Dante RX blocks, use qsys_set_component with channel.<N>.subscription.device/channel).",
    {
      action: z.enum(["add", "remove"]).describe("Add or remove the subscription."),
      txDevice: z.string().optional().describe("Source TX Dante device name (required for 'add')."),
      txChannel: z
        .union([z.string(), z.number().int().min(1)])
        .optional()
        .describe("TX channel number or name. Omit for bulk 1-to-1 routing."),
      rxDevice: z.string().describe("Destination RX Dante device name."),
      rxChannel: z
        .union([z.string(), z.number().int().min(1)])
        .optional()
        .describe("RX channel number or name. Omit for bulk 1-to-1 routing/removal."),
      dryRun: z
        .boolean()
        .default(false)
        .describe("When true, previews the exact netaudio command without modifying Dante routing."),
    },
    async (args) => {
      try {
        const result = await client.setSubscription(args);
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

  server.tool(
    "dante_rename_device",
    "Rename a Dante device on the LAN to match site naming conventions (e.g. 'mic-1-room-2a-d' -> 'GEM-ATND1061') and verify the new name comes back online.",
    {
      currentName: z.string().describe("Current Dante device name."),
      newName: z.string().describe("Target Dante device name."),
      dryRun: z.boolean().default(false),
    },
    async (args) => {
      try {
        const result = await client.renameDevice(args);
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

  server.tool(
    "dante_diagnose",
    "Run automated Dante network diagnostics: checks offline devices, sample rate mismatches, PTP clock leader health, broken/unsettled subscriptions, and netaudio daemon issues.",
    {},
    async () => {
      try {
        const result = await client.diagnose();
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

  server.tool(
    "dante_preset",
    "Save, inspect, list, or restore a Golden Dante Patch XML preset (Dante Controller-compatible). Defaults to dryRun=true on 'load' (runs 'show' preview).",
    {
      action: z.enum(["save", "load", "show", "list"]),
      filePath: z
        .string()
        .optional()
        .describe("Preset XML file path (required for save/load/show)."),
      deviceFilter: z
        .string()
        .optional()
        .describe("Optional Dante device name filter."),
      dryRun: z
        .boolean()
        .default(true)
        .describe("For 'load', defaults to true (previews via 'netaudio preset show' without modifying devices)."),
    },
    async (args) => {
      try {
        const result = await client.presetAction(args);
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

  server.tool(
    "dante_self_heal",
    "Compare live Dante subscriptions against an expected golden route list and self-heal dropped crosspoints (dryRun=true by default). Restores third-party RX routes via netaudio and returns exact qsys_set_component calls for Q-SYS Software Dante RX blocks.",
    {
      expectedRoutes: z
        .array(ExpectedRouteSchema)
        .min(1)
        .describe("Expected Dante TX -> RX crosspoints from the room's Golden Dante Patch."),
      dryRun: z
        .boolean()
        .default(true)
        .describe("When true (default), previews missing routes without changing Dante state."),
    },
    async ({ expectedRoutes, dryRun }) => {
      try {
        const result = await client.selfHealRoutes(expectedRoutes, dryRun);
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

  server.prompt(
    "troubleshoot_dante_network",
    "End-to-end Dante + Q-SYS audio troubleshooting and self-healing playbook using netaudio MCP tools and Q-SYS QRC.",
    {
      symptom: z
        .string()
        .optional()
        .describe("Optional reported symptom (e.g. 'mic audio missing in Q-SYS', 'clock dropout')."),
    },
    async ({ symptom }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: `Troubleshoot and self-heal the Dante audio network${symptom ? ` (symptom: ${symptom})` : ""}:
1. Call dante_diagnose to check online devices, sample rate alignment, PTP clock leader, and broken subscriptions.
2. Call dante_list_subscriptions and qsys_get_system_health to correlate Dante crosspoints with Q-SYS Software_Dante_RX / TX status.
3. If a Golden Dante Patch or expected route list is available, call dante_self_heal(dryRun=true) first, review the plan, then run dante_self_heal(dryRun=false).
4. For any Q-SYS Software Dante RX routes reported as qsys_qrc_required, apply them via qsys_set_component (channel.<N>.subscription.device and channel.<N>.subscription.channel).
5. Re-run dante_list_subscriptions and qsys_get_system_health to verify every route is Subscribed and Q-SYS reports OK.`,
          },
        },
      ],
    })
  );
}
