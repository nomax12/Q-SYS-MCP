import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MockQsysCore } from "../src/mock/mockCore.js";
import { CoreManager } from "../src/qrc/manager.js";
import { QsysStatusCode } from "../src/qrc/types.js";
import { collectSystemHealth, diagnoseSystem } from "../src/diagnostics/analyzer.js";
import { generateQplug, validateQplug } from "../src/plugins/qplugGenerator.js";
import { createQsysMcpServer } from "../src/server.js";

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
    expect(() => manager.assertWritable(roCore, "Display_Sony_BRAVIA.Reconnect", 1)).toThrow(/read-only mode/);
  });

  it("supports ResponseValues, Position updates, Trigger controls, and enriched QRC fields", async () => {
    await manager.connect({
      id: "qrc-rich",
      host: "127.0.0.1",
      port: mockCore.port,
      username: "admin",
      password: "secret",
    });

    const core = manager.resolveCore("qrc-rich");
    const { client } = core;

    // 1. Component.Set with ResponseValues: true returns authoritative state
    const setRes = await client.setComponentValues(
      "Main_Gain",
      [{ Name: "gain", Value: -6 }],
      { responseValues: true }
    );
    expect(typeof setRes).toBe("object");
    if (typeof setRes === "object" && setRes !== null) {
      expect(setRes.Name).toBe("Main_Gain");
      expect(setRes.Controls[0]?.Value).toBe(-6);
      expect(setRes.Controls[0]?.Legend).toBe("-6.0 dB");
    }

    // 2. Position write interpolates Value and updates Position
    const posRes = await client.setComponentValues(
      "Main_Gain",
      [{ Name: "gain", Position: 0.5 }],
      { responseValues: true }
    );
    expect(typeof posRes).toBe("object");
    if (typeof posRes === "object" && posRes !== null) {
      expect(posRes.Controls[0]?.Position).toBe(0.5);
      expect(posRes.Controls[0]?.Value).toBe(-40);
      expect(posRes.Controls[0]?.Legend).toBe("-40.0 dB");
    }

    // 2b. Position write on a Boolean control updates Value (0/1) even without ValueMin/ValueMax
    const boolPosRes = await client.setComponentValues(
      "Main_Gain",
      [{ Name: "mute", Position: 1 }],
      { responseValues: true }
    );
    expect(typeof boolPosRes).toBe("object");
    if (typeof boolPosRes === "object" && boolPosRes !== null) {
      expect(boolPosRes.Controls[0]?.Position).toBe(1);
      expect(boolPosRes.Controls[0]?.Value).toBe(1);
      expect(boolPosRes.Controls[0]?.String).toBe("true");
    }

    // 3. Trigger control (pulseMs: 0 recovers faulted plugin; pulseMs: 25 pulses momentary 1 -> 0)
    mockCore.setComponentControlValue("Display_Sony_BRAVIA", "status", QsysStatusCode.Fault);
    const trigRes = await client.triggerComponentControl("Display_Sony_BRAVIA", "Reconnect", {
      responseValues: true,
    });
    expect(trigRes.released).toBe(true);
    expect(typeof trigRes.pressResult).toBe("object");
    const postTriggerStatus = await client.getComponentValues("Display_Sony_BRAVIA", ["status"]);
    expect(postTriggerStatus.Controls[0]?.Value).toBe(QsysStatusCode.OK);

    const pulseRes = await client.triggerComponentControl("Display_Sony_BRAVIA", "Power", {
      pulseMs: 25,
      responseValues: true,
    });
    expect(pulseRes.released).toBe(true);
    if (typeof pulseRes.releaseResult === "object" && pulseRes.releaseResult !== null) {
      expect(pulseRes.releaseResult.Controls[0]?.Value).toBe(0);
    }

    // 4. Top-level Named Control trigger
    const namedTrig = await client.triggerNamedControl("SystemReset");
    expect(namedTrig.released).toBe(true);
    expect(namedTrig.pressResult.Name).toBe("SystemReset");
    expect(namedTrig.pressResult.Value).toBe(1);

    // 5. Enriched metadata (Legend, Choices, Disabled, Values) passes through GetControls & ChangeGroup.Poll
    mockCore.addComponent("RTA_EQ", "parametric_equalizer", [
      {
        Name: "response.curve",
        Type: "Float",
        Direction: "Read Only",
        Value: 0,
        String: "0.0dB",
        Legend: "Flat",
        Values: [0, 1.5, -2.0],
        Disabled: true,
        CssClass: "eq-curve",
      },
      {
        Name: "band.1.type",
        Type: "Text",
        Direction: "Read/Write",
        String: "Peaking",
        Choices: ["Peaking", "Low-Shelf", "High-Shelf"],
      },
    ]);

    const eqControls = await client.getComponentControls("RTA_EQ");
    const curve = eqControls.Controls.find((c) => c.Name === "response.curve");
    expect(curve?.Values).toEqual([0, 1.5, -2.0]);
    expect(curve?.Disabled).toBe(true);
    expect(curve?.Legend).toBe("Flat");

    await client.changeGroupAddComponentControl("eq-watch", "RTA_EQ", ["response.curve", "band.1.type"]);
    const cgPoll = await client.changeGroupPoll("eq-watch");
    const cgCurve = cgPoll.Changes.find((c) => c.Name === "response.curve");
    const cgBandType = cgPoll.Changes.find((c) => c.Name === "band.1.type");
    expect(cgCurve?.Values).toEqual([0, 1.5, -2.0]);
    expect(cgCurve?.Disabled).toBe(true);
    expect(cgCurve?.CssClass).toBe("eq-curve");
    expect(cgBandType?.Choices).toEqual(["Peaking", "Low-Shelf", "High-Shelf"]);
    await client.changeGroupDestroy("eq-watch");

    // 6. trigger_control audit entry does not break manager.rollback()
    manager.recordAudit({
      coreId: "qrc-rich",
      action: "set_component",
      target: "Main_Gain",
      previousValue: { Name: "Main_Gain", Controls: [{ Name: "gain", Value: -12 }] },
      newValue: [{ name: "gain", value: -40 }],
    });
    const trigAudit = manager.recordAudit({
      coreId: "qrc-rich",
      action: "trigger_control",
      target: "Display_Sony_BRAVIA.Reconnect",
      newValue: { triggered: true, pulseMs: 0 },
    });
    expect(trigAudit.action).toBe("trigger_control");

    const rb = await manager.rollback({ coreId: "qrc-rich", count: 1 });
    expect(rb.rolledBack.length).toBe(1);
    expect(rb.rolledBack[0]?.target).toBe("Main_Gain");
  });

  it("retries momentary trigger release, records audit, and surfaces releaseError when release fails", async () => {
    await manager.connect({
      id: "trig-fail",
      host: "127.0.0.1",
      port: mockCore.port,
      username: "admin",
      password: "secret",
    });

    const { client: qrcClient } = manager.resolveCore("trig-fail");
    const origSetComponent = qrcClient.setComponentValues.bind(qrcClient);
    let releaseAttempts = 0;

    vi.spyOn(qrcClient, "setComponentValues").mockImplementation(((
      name: string,
      controls: Array<{ Name: string; Value?: number | string | boolean; Position?: number; Ramp?: number }>,
      options?: { responseValues?: boolean }
    ) => {
      if (controls[0]?.Value === 0) {
        releaseAttempts += 1;
        return Promise.reject(new Error("QRC socket dropped during release"));
      }
      return origSetComponent(name, controls, options);
    }) as typeof qrcClient.setComponentValues);

    const server = createQsysMcpServer(manager);
    const mcpClient = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);

    try {
      const toolRes = await mcpClient.callTool({
        name: "qsys_trigger_control",
        arguments: {
          coreId: "trig-fail",
          componentName: "Display_Sony_BRAVIA",
          controlName: "Power",
          pulseMs: 15,
        },
      });

      expect(releaseAttempts).toBe(2); // initial release + 1 retry
      expect(toolRes.isError).toBe(true);

      const textContent = (toolRes.content as Array<{ type: string; text: string }>)[0]?.text ?? "{}";
      const parsed = JSON.parse(textContent);
      expect(parsed.triggered).toBe(true);
      expect(parsed.released).toBe(false);
      expect(parsed.releaseError).toContain("QRC socket dropped during release");

      const audits = manager.getAuditLog("trig-fail");
      expect(audits.length).toBe(1);
      expect(audits[0]?.action).toBe("trigger_control");
      expect(audits[0]?.target).toBe("Display_Sony_BRAVIA.Power");
      expect(audits[0]?.newValue).toMatchObject({
        triggered: true,
        pulseMs: 15,
        released: false,
        releaseError: "QRC socket dropped during release",
      });
    } finally {
      await mcpClient.close();
      await server.close();
    }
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
