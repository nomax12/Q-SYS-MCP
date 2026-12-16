import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { MockQsysCore } from "../src/mock/mockCore.js";
import { CoreManager } from "../src/qrc/manager.js";
import { QsysStatusCode } from "../src/qrc/types.js";
import {
  runRoomReadinessCheck,
  runSelfHeal,
  traceSignalPath,
} from "../src/diagnostics/selfHeal.js";

describe("Self-Healing, Rollback, Signal-Path Tracing & Room Readiness", () => {
  let mockCore: MockQsysCore;
  let manager: CoreManager;

  beforeEach(async () => {
    mockCore = new MockQsysCore({ injectInitialIssues: true });
    // Add a clipping mic preamp and a faulted display plugin to test all self-heal paths
    mockCore.addComponent("Mic_Preamp", "mic_preamp", [
      { Name: "status", Type: "Status", Value: QsysStatusCode.OK, String: "OK" },
      { Name: "gain", Type: "Float", Value: 15, String: "15.0dB", ValueMin: -60, ValueMax: 30 },
      { Name: "clip", Type: "Boolean", Value: 1, String: "true" },
      { Name: "rms.meter", Type: "Float", Value: -12, String: "-12.0dB" },
    ]);
    mockCore.setComponentControlValue("Display_Sony_BRAVIA", "status", QsysStatusCode.Fault);

    await mockCore.start(0);
    manager = new CoreManager();
    await manager.connect({
      id: "heal-core",
      host: "127.0.0.1",
      port: mockCore.port,
    });
  });

  afterEach(async () => {
    await manager.disconnect();
    await mockCore.stop();
  });

  it("previews safe fixes in dryRun without mutating state, then heals and verifies in live mode", async () => {
    const preview = await runSelfHeal(manager, {
      coreId: "heal-core",
      dryRun: true,
      clipAttenuationDb: 6,
    });

    expect(preview.dryRun).toBe(true);
    expect(preview.executedActions).toEqual([]);
    expect(preview.plannedActions.map((a) => a.type).sort()).toEqual([
      "attenuate_clip",
      "reconnect_plugin",
      "wake_standby",
    ]);

    // Execute live self-heal
    const live = await runSelfHeal(manager, {
      coreId: "heal-core",
      dryRun: false,
      clipAttenuationDb: 6,
      verifyDelayMs: 20,
    });

    expect(live.dryRun).toBe(false);
    expect(live.batchId).toBeTruthy();
    expect(live.executedActions.every((a) => a.success)).toBe(true);
    expect(live.resolvedIssues.length).toBeGreaterThanOrEqual(3);
    // NV32H_Table (physical PoE++ missing) remains in remainingIssues
    expect(live.remainingIssues.some((i) => i.component === "NV32H_Table")).toBe(true);

    // Roll back the entire healing batch in 1 call
    const rb = await manager.rollback({ coreId: "heal-core", batchId: live.batchId });
    expect(rb.rolledBack.length).toBe(3);

    // Verify Amp_CXQ_4K4 returned to standby=1 and Mic_Preamp returned to gain=15
    const { client } = manager.resolveCore("heal-core");
    const amp = await client.getComponentValues("Amp_CXQ_4K4", ["standby"]);
    expect(amp.Controls[0]?.Value).toBe(1);
    const mic = await client.getComponentValues("Mic_Preamp", ["gain"]);
    expect(mic.Controls[0]?.Value).toBe(15);
  });

  it("refuses to unmute a channel whose gain exceeds maxGainDbForUnmute", async () => {
    mockCore.addComponent("Hot_Output", "gain", [
      { Name: "status", Type: "Status", Value: QsysStatusCode.OK, String: "OK" },
      { Name: "gain", Type: "Float", Value: 12, String: "12.0dB" },
      { Name: "mute", Type: "Boolean", Value: 1, String: "muted" },
    ]);

    const report = await runSelfHeal(manager, {
      coreId: "heal-core",
      nameFilter: "Hot_Output",
      dryRun: false,
      allowUnmute: true,
      maxGainDbForUnmute: 0,
      verifyDelayMs: 10,
    });

    expect(report.plannedActions.length).toBe(0);
    expect(report.blockedBySafety.length).toBe(1);
    expect(report.blockedBySafety[0]?.reason).toMatch(/exceeds maxGainDbForUnmute/);
  });

  it("traces audio signal path and identifies the exact blocked stage", async () => {
    const { client } = manager.resolveCore("heal-core");
    const trace = await traceSignalPath(client, "heal-core", {
      stages: ["Mic_Preamp", "Main_Gain", "Amp_CXQ_4K4"],
      sampleMs: 60,
    });

    expect(trace.stages.length).toBe(3);
    expect(trace.stages[0]?.state).toBe("passing");
    expect(trace.stages[1]?.state).toBe("passing");
    expect(trace.stages[2]?.state).toBe("blocked");
    expect(trace.bottleneck?.componentName).toBe("Amp_CXQ_4K4");
    expect(trace.bottleneck?.reason).toMatch(/Standby/i);
  });

  it("runs room readiness check and transitions from DEGRADED to READY after autoHeal", async () => {
    // Scope to just the audio/display components (excluding missing NV32H)
    mockCore.engineStatus.Status = { Code: QsysStatusCode.OK, String: "OK" };

    const before = await runRoomReadinessCheck(manager, {
      coreId: "heal-core",
      nameFilter: "Amp_CXQ_4K4",
      autoHeal: false,
    });
    expect(before.verdict).toBe("DEGRADED");

    const after = await runRoomReadinessCheck(manager, {
      coreId: "heal-core",
      nameFilter: "Amp_CXQ_4K4",
      autoHeal: true,
    });
    expect(after.verdict).toBe("READY");
    expect(after.healingReport?.resolvedIssues.length).toBeGreaterThanOrEqual(1);
  });
});
