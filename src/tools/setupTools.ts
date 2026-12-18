import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CoreManager } from "../qrc/manager.js";
import {
  commissionSkeletonOnCore,
  generateSetupGuide,
  verifySkeletonAgainstCore,
} from "../setup/setupGuide.js";

const DiscoveredDeviceSchema = z.object({
  name: z.string().describe("Device name / QDP hostname (e.g. 'Core-8-Flex', 'AMP-Rack-1')."),
  type: z.string().optional().describe("Device type string from discovery or inventory."),
  platform: z.string().optional().describe("Q-SYS hardware platform (e.g. 'Core 8 Flex', 'CX-Q 4K4', 'NV-32-H')."),
  partNumber: z.string().optional(),
  firmwareVersion: z.string().optional(),
  lanAIp: z.string().optional(),
  lanBIp: z.string().optional(),
  sourceIp: z.string().optional(),
  isCore: z.boolean().optional(),
  designName: z.string().optional(),
  manufacturer: z.string().optional().describe("Manufacturer for third-party devices (e.g. 'Shure', 'Samsung', 'Aurora')."),
  model: z.string().optional(),
  protocol: z
    .enum(["qdp", "dante", "aes67", "tcp", "udp", "http", "serial", "other"])
    .optional(),
  port: z.number().int().min(1).max(65535).optional(),
  role: z
    .enum([
      "core",
      "amp",
      "dsp_io",
      "video_endpoint",
      "camera",
      "touchscreen",
      "microphone",
      "display",
      "switcher",
      "other",
    ])
    .optional(),
});

const BaselineControlSchema = z.object({
  name: z.string().describe("Q-SYS control name (e.g. 'gain', 'mute', 'level')."),
  value: z.union([z.number(), z.string()]).describe("Baseline value to apply during commissioning."),
  description: z.string().optional(),
});

const ExpectedComponentSchema = z.object({
  codeName: z.string().describe("Exact Q-SYS Component Code Name (e.g. 'Program_Gain')."),
  componentType: z.string().describe("Q-SYS block type hint (e.g. 'gain', 'meter', 'snapshot_controller')."),
  required: z.boolean().default(true),
  purpose: z.string(),
  scriptAccess: z.enum(["External", "All"]).default("External"),
  baselineControls: z.array(BaselineControlSchema).optional(),
  isSnapshotBank: z.boolean().optional(),
  snapshotBankNumber: z.number().int().min(1).max(24).optional(),
});

export function registerSetupTools(server: McpServer, manager: CoreManager): void {
  server.tool(
    "qsys_generate_setup_guide",
    "Generate a minimal-GUI, step-by-step Q-SYS Designer setup guide and machine-readable component contract from discovered network devices (QDP / AV LAN scan) and a room profile so the engineer only wires the bare DSP skeleton in Designer and hands everything else off to MCP.",
    {
      roomName: z.string().describe("Room or system name (e.g. 'Boardroom A', 'Lab Core 8 Flex')."),
      roomProfile: z
        .enum(["test_bench", "conference_room", "divisible_room", "auditorium", "custom"])
        .default("conference_room")
        .describe("Standard room skeleton template to generate."),
      devices: z
        .array(DiscoveredDeviceSchema)
        .default([])
        .describe("Discovered network devices (compatible with QDP scan results plus third-party Dante/AES67/IP gear)."),
      includeDynamicDeviceHost: z
        .boolean()
        .optional()
        .describe("Include a single Dynamic_Device_Host .qplug block for runtime third-party IP control (auto-enabled when IP third-party devices are present)."),
      customComponents: z
        .array(ExpectedComponentSchema)
        .optional()
        .describe("Optional additional or override Named Components to include in the skeleton contract."),
    },
    async (args) => {
      try {
        const result = generateSetupGuide(args);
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
    "qsys_verify_skeleton",
    "Verify a live running Q-SYS Core against the expected DSP skeleton contract produced by qsys_generate_setup_guide. Flags missing components, forgotten Script Access=External settings, Code Name typos/case mismatches, and degraded hardware status.",
    {
      coreId: z.string().optional().describe("ID of the connected Q-SYS Core. Optional when only one Core is connected."),
      expectedContract: z
        .array(ExpectedComponentSchema)
        .min(1)
        .describe("Expected Named Components from qsys_generate_setup_guide.expectedContract."),
    },
    async ({ coreId, expectedContract }) => {
      try {
        const result = await verifySkeletonAgainstCore(manager, expectedContract, coreId);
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
    "qsys_commission_skeleton",
    "Commission a verified Q-SYS DSP skeleton by applying baseline gain/mute/control values and saving the baseline Snapshot Bank. Defaults to dryRun=true for preview; respects readOnly and maxGainDb guardrails and logs a batchId for 1-click qsys_rollback.",
    {
      coreId: z.string().optional().describe("ID of the connected Q-SYS Core. Optional when only one Core is connected."),
      expectedContract: z
        .array(ExpectedComponentSchema)
        .min(1)
        .describe("Expected Named Components (with baselineControls / isSnapshotBank) from qsys_generate_setup_guide."),
      dryRun: z
        .boolean()
        .default(true)
        .describe("When true (default), previews all planned baseline writes and guardrail checks without modifying the Core."),
      saveBaselineSnapshot: z
        .boolean()
        .default(true)
        .describe("When true, saves the configured baseline state to any Snapshot Bank defined in the contract."),
    },
    async ({ coreId, expectedContract, dryRun, saveBaselineSnapshot }) => {
      try {
        const result = await commissionSkeletonOnCore(manager, expectedContract, {
          coreId,
          dryRun,
          saveBaselineSnapshot,
        });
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
    "guided_system_setup",
    "Minimal-GUI Q-SYS setup & commissioning playbook: discover network devices -> generate step-by-step Designer skeleton guide -> verify after Save to Core & Run -> commission baselines & readiness check.",
    {
      roomName: z.string().describe("Target room or system name."),
      roomProfile: z
        .string()
        .optional()
        .describe("Room profile: test_bench, conference_room, divisible_room, auditorium, or custom."),
    },
    async ({ roomName, roomProfile }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: `Guide the engineer through minimal-GUI Q-SYS setup and automated commissioning for "${roomName}" (profile: ${roomProfile ?? "conference_room"}):
1. Gather discovered network devices (from QDP/LAN discovery if available, or ask for connected gear IPs/models).
2. Call qsys_generate_setup_guide to produce the minimal Q-SYS Designer checklist and expectedContract.
3. Present the markdownGuide clearly so the engineer only adds required Inventory, drops the DSP skeleton with exact Code Names + Script Access=External, and clicks Save to Core & Run.
4. Once the engineer confirms the design is running on the Core, call qsys_verify_skeleton with expectedContract and fix any missing/mismatched components.
5. Call qsys_commission_skeleton with dryRun=true first to preview baseline writes, then dryRun=false to apply baselines and save Snapshot Bank 1.
6. Finish with qsys_room_readiness_check and report the pass/fail commissioning summary plus the rollback batchId.`,
          },
        },
      ],
    })
  );
}
