import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { MockQsysCore } from "../src/mock/mockCore.js";
import { CoreManager } from "../src/qrc/manager.js";
import { collectSystemHealth, diagnoseSystem } from "../src/diagnostics/analyzer.js";
import { generateQplug, validateQplug } from "../src/plugins/qplugGenerator.js";

describe("Q-SYS MCP Server — QRC, Monitoring, Diagnostics & .qplug", () => {
  let mockCore: MockQsysCore;
  let manager: CoreManager;

  beforeEach(async () => {
    mockCore = new MockQsysCore({
      username: "admin",
      password: "secret",
      injectInitialIssues: true,
    });
    await mockCore.start(0);
    manager = new CoreManager();
  });

  afterEach(async () => {
    await manager.disconnect();
    await mockCore.stop();
  });

  it("connects with auth, monitors health, diagnoses faults, and verifies remediation", async () => {
    const status = await manager.connect({
      id: "lab-core",
      host: "127.0.0.1",
      port: mockCore.port,
      username: "admin",
      password: "secret",
      maxGainDb: 0,
    });

    expect(status?.Platform).toBe("Core 110f");
    expect(status?.DesignName).toBe("Boardroom_AV_v2");

    const { client } = manager.resolveCore("lab-core");
    const health = await collectSystemHealth(client);

    expect(health.overallHealth).toBe("critical");
    expect(health.summary.totalComponents).toBe(4);
    expect(health.summary.missingOrNotPresent).toBe(1);

    const diagnosis = diagnoseSystem(health, client.statusHistory, "lab-core");
    expect(diagnosis.findingCount.critical).toBeGreaterThanOrEqual(1);
    expect(diagnosis.findings.some((f) => f.component === "NV32H_Table" && f.category === "offline_missing")).toBe(true);
    expect(diagnosis.findings.some((f) => f.component === "Amp_CXQ_4K4" && f.category === "thermal_power")).toBe(true);

    // Remediate: wake Amp_CXQ_4K4 from standby
    await client.setComponentValues("Amp_CXQ_4K4", [{ Name: "standby", Value: 0 }]);

    const afterHealth = await collectSystemHealth(client);
    const amp = afterHealth.components.find((c) => c.name === "Amp_CXQ_4K4");
    expect(amp?.alerts.length).toBe(0);
  });

  it("enforces readOnly and maxGainDb safety guardrails", async () => {
    await manager.connect({
      id: "guarded",
      host: "127.0.0.1",
      port: mockCore.port,
      username: "admin",
      password: "secret",
      maxGainDb: 5,
    });

    const core = manager.resolveCore("guarded");
    expect(() => manager.assertWritable(core, "Main_Gain.gain", 12)).toThrow(/maxGainDb=5/);
    expect(() => manager.assertWritable(core, "Main_Gain.gain", -6)).not.toThrow();

    await manager.connect({
      id: "ro-core",
      host: "127.0.0.1",
      port: mockCore.port,
      username: "admin",
      password: "secret",
      readOnly: true,
    });
    const roCore = manager.resolveCore("ro-core");
    expect(() => manager.assertWritable(roCore, "Main_Gain.mute", 0)).toThrow(/read-only mode/);
  });

  it("supports ChangeGroup creation, polling, and cleanup", async () => {
    await manager.connect({
      id: "cg-core",
      host: "127.0.0.1",
      port: mockCore.port,
      username: "admin",
      password: "secret",
    });

    const { client } = manager.resolveCore("cg-core");
    await client.changeGroupAddControl("vol-watch", ["RoomVolume"]);
    const firstPoll = await client.changeGroupPoll("vol-watch");
    expect(firstPoll.Changes.length).toBe(1);
    expect(firstPoll.Changes[0]?.Name).toBe("RoomVolume");

    // Second poll with no changes returns empty
    const secondPoll = await client.changeGroupPoll("vol-watch");
    expect(secondPoll.Changes.length).toBe(0);

    // Modify control -> appears in next poll
    await client.setNamedControl("RoomVolume", -10);
    const thirdPoll = await client.changeGroupPoll("vol-watch");
    expect(thirdPoll.Changes.length).toBe(1);
    expect(thirdPoll.Changes[0]?.Value).toBe(-10);

    await client.changeGroupDestroy("vol-watch");
  });

  it("generates and validates TCP, HTTP, and Serial .qplug Lua plugins", () => {
    const tcpPlugin = generateQplug({
      manufacturer: "Sony",
      model: "BRAVIA_Pro",
      protocol: "tcp",
      defaultPort: 20060,
      lineEnding: "\\n",
      controls: [
        {
          name: "Power",
          label: "Display Power",
          controlType: "Button",
          buttonType: "Toggle",
          commandOn: "*SCPOWR0000000000000001",
          commandOff: "*SCPOWR0000000000000000",
          pollCommand: "*SEPOWR################",
          responsePattern: "%*SAPOWR0+(%d)",
        },
        {
          name: "Volume",
          controlType: "Knob",
          controlUnit: "Percent",
          min: 0,
          max: 100,
          commandTemplate: "*SCVOLU{{value}}",
        },
      ],
    });

    expect(tcpPlugin.filename).toBe("Sony_BRAVIA_Pro.qplug");
    const tcpCheck = validateQplug(tcpPlugin.source);
    expect(tcpCheck.valid).toBe(true);
    expect(tcpCheck.errors).toEqual([]);
    expect(tcpCheck.summary.estimatedControls).toBe(4); // Status + Reconnect + Power + Volume

    const httpPlugin = generateQplug({
      manufacturer: "Shelly",
      model: "Pro4PM",
      protocol: "http",
      httpScheme: "http",
      httpAuthType: "bearer",
      controls: [
        {
          name: "Relay1",
          controlType: "Button",
          buttonType: "Toggle",
          httpMethod: "POST",
          httpPath: "/rpc/Switch.Set",
          httpBodyTemplate: '{"id":0,"on":{{value}}}',
        },
      ],
    });
    expect(validateQplug(httpPlugin.source).valid).toBe(true);

    const serialPlugin = generateQplug({
      manufacturer: "Extron",
      model: "SW4_HD",
      protocol: "serial",
      baudRate: 9600,
      controls: [
        {
          name: "Input1",
          controlType: "Button",
          buttonType: "Trigger",
          commandOn: "1!",
        },
      ],
    });
    expect(validateQplug(serialPlugin.source).valid).toBe(true);
  });

  it("flags invalid .qplug files with unbalanced Lua blocks or banned calls", () => {
    const broken = `
      PluginInfo = { Name = "Bad" }
      function GetProperties()
        os.execute("rm -rf /")
        if true then
    `;
    const check = validateQplug(broken);
    expect(check.valid).toBe(false);
    expect(check.errors.some((e) => e.includes("os.execute"))).toBe(true);
    expect(check.errors.some((e) => e.includes("Lua block mismatch"))).toBe(true);
  });
});
