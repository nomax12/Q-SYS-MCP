import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { MockQsysCore } from "../src/mock/mockCore.js";
import { CoreManager } from "../src/qrc/manager.js";
import {
  commissionSkeletonOnCore,
  generateSetupGuide,
  verifySkeletonAgainstCore,
} from "../src/setup/setupGuide.js";

describe("Guided Minimal-GUI Setup & Automated Commissioning", () => {
  let mockCore: MockQsysCore;
  let manager: CoreManager;

  beforeEach(async () => {
    mockCore = new MockQsysCore({ injectInitialIssues: true });
    await mockCore.start(0);
    manager = new CoreManager();
  });

  afterEach(async () => {
    await manager.disconnect();
    await mockCore.stop();
  });

  it("generates a minimal Designer setup guide from QDP + third-party devices and flags firmware mismatches", () => {
    const guide = generateSetupGuide({
      roomName: "Boardroom A",
      roomProfile: "conference_room",
      devices: [
        {
          name: "Core-8-Flex",
          platform: "Core 8 Flex",
          lanAIp: "192.168.50.215",
          firmwareVersion: "9.12.0",
          isCore: true,
        },
        {
          name: "Amp_CXQ_4K4",
          platform: "CX-Q 4K4",
          lanAIp: "192.168.50.216",
          firmwareVersion: "9.12.0",
          protocol: "qdp",
        },
        {
          name: "NV32H_Table",
          platform: "NV-32-H",
          lanAIp: "192.168.50.217",
          firmwareVersion: "9.10.2",
          protocol: "qdp",
        },
        {
          name: "Shure_MXA920",
          manufacturer: "Shure",
          model: "MXA920",
          sourceIp: "192.168.50.220",
          protocol: "dante",
        },
        {
          name: "Display_Front",
          manufacturer: "Samsung",
          model: "QM85C",
          sourceIp: "192.168.50.225",
          protocol: "tcp",
          port: 1515,
        },
      ],
    });

    expect(guide.targetCore?.name).toBe("Core-8-Flex");
    expect(guide.targetCore?.platform).toBe("Core 8 Flex");
    expect(guide.inventory).toHaveLength(2);
    expect(guide.inventory.map((i) => i.deviceName)).toEqual(["Amp_CXQ_4K4", "NV32H_Table"]);
    expect(guide.thirdPartyDevices).toHaveLength(2);

    // Auto-added Video_Router (from NV-32-H), Network_Audio_RX (from Dante), and Dynamic_Device_Host (from TCP display)
    const names = guide.expectedContract.map((c) => c.codeName);
    expect(names).toContain("Mic_Mixer");
    expect(names).toContain("Program_Gain");
    expect(names).toContain("Video_Router");
    expect(names).toContain("Network_Audio_RX");
    expect(names).toContain("Dynamic_Device_Host");

    // Firmware mismatch warning surfaced
    expect(guide.warnings.some((w) => w.includes("firmware mismatch"))).toBe(true);
    expect(guide.markdownGuide).toContain("Minimal-GUI Q-SYS Designer Setup Guide");
    expect(guide.markdownGuide).toContain("Script Access");
  });

  it("verifies live Core components, detects exact matches, case/typo mismatches, degraded status, and missing blocks", async () => {
    await manager.connect({
      id: "lab-core",
      host: "127.0.0.1",
      port: mockCore.port,
    });

    const verification = await verifySkeletonAgainstCore(
      manager,
      [
        {
          codeName: "Main_Gain",
          componentType: "gain",
          required: true,
          purpose: "Program gain",
          scriptAccess: "External",
        },
        {
          codeName: "Display_Sony_BRAVIA",
          componentType: "plugin",
          required: true,
          purpose: "Display plugin with status=OK ('Connected')",
          scriptAccess: "External",
        },
        {
          codeName: "NV32H_Table",
          componentType: "video_endpoint",
          required: true,
          purpose: "Faulted/missing NV endpoint",
          scriptAccess: "External",
        },
        {
          codeName: "amp_cxq_4k4", // Wrong casing vs Amp_CXQ_4K4 on mock core
          componentType: "amp",
          required: true,
          purpose: "Amp with case mismatch",
          scriptAccess: "External",
        },
        {
          codeName: "Room_Presets",
          componentType: "snapshot_controller",
          required: true,
          purpose: "Missing snapshot bank",
          scriptAccess: "External",
        },
      ],
      "lab-core"
    );

    expect(verification.passed).toBe(false);
    expect(verification.summary.ok).toBe(2); // Main_Gain + Display_Sony_BRAVIA (status 0 / "Connected")
    expect(verification.summary.degraded).toBe(1); // NV32H_Table (Missing)
    expect(verification.summary.mismatched).toBe(1); // amp_cxq_4k4 -> Amp_CXQ_4K4
    expect(verification.summary.missingRequired).toBe(1); // Room_Presets

    const mismatch = verification.checks.find((c) => c.codeName === "amp_cxq_4k4");
    expect(mismatch?.status).toBe("case_or_typo_mismatch");
    expect(mismatch?.matchedLiveName).toBe("Amp_CXQ_4K4");
  });

  it("commissions baseline controls with dryRun preview, live apply, maxGainDb guardrail, and 1-click rollback", async () => {
    await manager.connect({
      id: "lab-core",
      host: "127.0.0.1",
      port: mockCore.port,
      maxGainDb: 0,
    });

    const contract = [
      {
        codeName: "Main_Gain",
        componentType: "gain",
        required: true,
        purpose: "Program gain",
        scriptAccess: "External" as const,
        baselineControls: [
          { name: "gain", value: -3 },
          { name: "mute", value: 0 },
        ],
      },
    ];

    // 1. Dry run previews without modifying Core
    const preview = await commissionSkeletonOnCore(manager, contract, {
      coreId: "lab-core",
      dryRun: true,
    });
    expect(preview.passed).toBe(true);
    expect(preview.summary.planned).toBe(1);
    expect(preview.summary.applied).toBe(0);

    const { client } = manager.resolveCore("lab-core");
    const before = await client.getComponentValues("Main_Gain", ["gain"]);
    expect(before.Controls[0]?.Value).toBe(-12);

    // 2. Live apply writes baseline and captures rollback batchId
    const applied = await commissionSkeletonOnCore(manager, contract, {
      coreId: "lab-core",
      dryRun: false,
    });
    expect(applied.passed).toBe(true);
    expect(applied.summary.applied).toBe(1);
    expect(applied.batchId).toBeDefined();

    const afterApply = await client.getComponentValues("Main_Gain", ["gain"]);
    expect(afterApply.Controls[0]?.Value).toBe(-3);

    // 3. Rollback restores original -12 dB
    const rolled = await manager.rollback({ coreId: "lab-core", batchId: applied.batchId });
    expect(rolled.rolledBack).toHaveLength(1);

    const afterRollback = await client.getComponentValues("Main_Gain", ["gain"]);
    expect(afterRollback.Controls[0]?.Value).toBe(-12);

    // 4. Safety guardrail blocks gain above maxGainDb (0 dB) even in dryRun
    const unsafe = await commissionSkeletonOnCore(
      manager,
      [
        {
          codeName: "Main_Gain",
          componentType: "gain",
          required: true,
          purpose: "Unsafe gain",
          scriptAccess: "External",
          baselineControls: [{ name: "gain", value: 12 }],
        },
      ],
      { coreId: "lab-core", dryRun: true }
    );
    expect(unsafe.passed).toBe(false);
    expect(unsafe.summary.errors).toBe(1);
    expect(unsafe.actions[0]?.reason).toContain("maxGainDb");
  });

  it("reports status code 5 (Initializing) separately without failing verification", async () => {
    mockCore.setComponentControlValue("NV32H_Table", "status", 5);

    await manager.connect({
      id: "lab-core",
      host: "127.0.0.1",
      port: mockCore.port,
    });

    const verification = await verifySkeletonAgainstCore(
      manager,
      [
        {
          codeName: "Main_Gain",
          componentType: "gain",
          required: true,
          purpose: "Program gain",
          scriptAccess: "External",
        },
        {
          codeName: "NV32H_Table",
          componentType: "video_endpoint",
          required: true,
          purpose: "Initializing NV endpoint",
          scriptAccess: "External",
        },
      ],
      "lab-core"
    );

    expect(verification.passed).toBe(true);
    expect(verification.summary.ok).toBe(1);
    expect(verification.summary.initializing).toBe(1);
    expect(verification.summary.degraded).toBe(0);

    const initCheck = verification.checks.find((c) => c.codeName === "NV32H_Table");
    expect(initCheck?.status).toBe("initializing");
    expect(verification.nextStep).toMatch(/wait.*re-run/i);
  });

  it("skips Snapshot.Save when any baseline control write fails", async () => {
    await manager.connect({
      id: "lab-core",
      host: "127.0.0.1",
      port: mockCore.port,
      maxGainDb: 0,
    });

    const { client } = manager.resolveCore("lab-core");
    const saveSpy = vi.spyOn(client, "saveSnapshot");

    const result = await commissionSkeletonOnCore(
      manager,
      [
        {
          codeName: "Main_Gain",
          componentType: "gain",
          required: true,
          purpose: "Failing baseline write (exceeds maxGainDb)",
          scriptAccess: "External",
          baselineControls: [{ name: "gain", value: 12 }],
        },
        {
          codeName: "Display_Sony_BRAVIA", // live component treated as snapshot bank in contract
          componentType: "snapshot_controller",
          required: true,
          purpose: "Baseline snapshot bank",
          scriptAccess: "External",
          isSnapshotBank: true,
          snapshotBankNumber: 1,
        },
      ],
      { coreId: "lab-core", dryRun: false, saveBaselineSnapshot: true }
    );

    expect(result.passed).toBe(false);
    expect(result.summary.errors).toBe(1);
    expect(saveSpy).not.toHaveBeenCalled();

    const snapAction = result.actions.find((a) => a.action === "save_snapshot");
    expect(snapAction?.status).toBe("skipped");
    expect(snapAction?.reason).toMatch(/baseline control writes failed/i);
  });
});
