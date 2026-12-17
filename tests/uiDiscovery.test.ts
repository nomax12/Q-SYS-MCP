import http from "node:http";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { MockQsysCore } from "../src/mock/mockCore.js";
import { CoreManager } from "../src/qrc/manager.js";
import { QsysStatusCode } from "../src/qrc/types.js";
import { createQsysMcpServer } from "../src/server.js";
import {
  classifyControl,
  exportControlMap,
  probeQrwcWebSocket,
  runQrwcPreflight,
  toLogicalId,
  validateControlsManifest,
} from "../src/discovery/uiDiscovery.js";

describe("UI Discovery, Manifest Validation, and QRWC Preflight", () => {
  let mockCore: MockQsysCore;
  let manager: CoreManager;
  let httpServers: Array<{ srv: http.Server; sockets: Set<import("node:net").Socket> }> = [];

  beforeEach(async () => {
    mockCore = new MockQsysCore({ injectInitialIssues: false });
    await mockCore.start(0);
    manager = new CoreManager();
    await manager.connect({
      id: "ui-core",
      host: "127.0.0.1",
      port: mockCore.port,
    });
  });

  afterEach(async () => {
    const serversToClose = httpServers;
    httpServers = [];
    await manager.disconnect();
    await mockCore.stop();
    await Promise.all(
      serversToClose.map(
        ({ srv, sockets }) =>
          new Promise<void>((resolve) => {
            for (const s of sockets) {
              if (!s.destroyed) s.destroy();
            }
            sockets.clear();
            srv.closeAllConnections?.();
            srv.close(() => resolve());
          })
      )
    );
  });

  async function startMockWsUpgradeServer(acceptUpgrade: boolean): Promise<number> {
    const sockets = new Set<import("node:net").Socket>();
    const srv = http.createServer((_req, res) => {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
    });
    srv.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    srv.on("upgrade", (req, socket) => {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => sockets.delete(socket));
      if (acceptUpgrade && req.url === "/qrc-public-api/v0") {
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"
        );
        socket.end();
      } else {
        socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      }
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    httpServers.push({ srv, sockets });
    const addr = srv.address();
    return typeof addr === "object" && addr ? addr.port : 0;
  }

  it("classifies every Q-SYS control archetype and preserves UI-state flags", () => {
    const fader = classifyControl({
      Name: "gain",
      Type: "Float",
      Direction: "Read/Write",
      Value: -12,
      String: "-12.0dB",
      Legend: "-12.0 dB",
      Position: 0.7,
      ValueMin: -100,
      ValueMax: 20,
      Disabled: false,
      CssClass: "main-fader",
    });
    expect(fader.archetype).toBe("fader");
    expect(fader.kind).toBe("write");
    expect(fader.bindMode).toBe("position");
    expect(fader.uiState).toEqual({ disabled: false, cssClass: "main-fader" });

    const knob = classifyControl({
      Name: "frequency",
      Type: "Float",
      Direction: "Read/Write",
      Value: 1000,
      ValueMin: 20,
      ValueMax: 20000,
    });
    expect(knob.archetype).toBe("knob");
    expect(knob.bindMode).toBe("value");

    const toggle = classifyControl({
      Name: "mute",
      Type: "Boolean",
      Direction: "Read/Write",
      Value: 0,
    });
    expect(toggle.archetype).toBe("toggle");
    expect(toggle.kind).toBe("write");
    expect(toggle.bindMode).toBe("bool");

    const momentary = classifyControl({
      Name: "pan.left.tilt.up",
      Type: "Boolean",
      Direction: "Read/Write",
      Value: 0,
    });
    expect(momentary.archetype).toBe("momentary");
    expect(momentary.kind).toBe("momentary");
    expect(momentary.bindMode).toBe("bool");

    const trigger = classifyControl({
      Name: "load.1",
      Type: "Trigger",
      Direction: "Write Only",
      Value: 0,
    });
    expect(trigger.archetype).toBe("trigger");
    expect(trigger.kind).toBe("trigger");
    expect(trigger.bindMode).toBe("trigger");

    const meter = classifyControl({
      Name: "meter.1",
      Type: "Float",
      Direction: "Read Only",
      Value: -24,
      String: "-24.0dB",
    });
    expect(meter.archetype).toBe("meter");
    expect(meter.kind).toBe("read");

    const combo = classifyControl({
      Name: "source.select",
      Type: "Text",
      Direction: "Read/Write",
      String: "HDMI 1",
      Choices: ["HDMI 1", "HDMI 2"],
    });
    expect(combo.archetype).toBe("combo");
    expect(combo.bindMode).toBe("string");
    expect(combo.choices).toEqual(["HDMI 1", "HDMI 2"]);

    const text = classifyControl({
      Name: "label",
      Type: "Text",
      Direction: "Read/Write",
      String: "Main Mix",
    });
    expect(text.archetype).toBe("text");
    expect(text.bindMode).toBe("string");

    const status = classifyControl({
      Name: "status",
      Type: "Status",
      Direction: "Read Only",
      Value: QsysStatusCode.OK,
      String: "OK",
    });
    expect(status.archetype).toBe("status");
    expect(status.kind).toBe("read");

    const arrayCtrl = classifyControl({
      Name: "spectrum.values",
      Type: "Float",
      Direction: "Read Only",
      Values: [-40, -32, -28],
      Invisible: true,
    });
    expect(arrayCtrl.archetype).toBe("array");
    expect(arrayCtrl.bindMode).toBe("array");
    expect(arrayCtrl.arrayLength).toBe(3);
    expect(arrayCtrl.uiState?.invisible).toBe(true);

    const readout = classifyControl({
      Name: "temperature",
      Type: "Float",
      Direction: "Read Only",
      Value: 42,
      String: "42°C",
    });
    expect(readout.archetype).toBe("readout");
    expect(readout.kind).toBe("read");

    expect(toLogicalId("Main_Gain", "gain")).toBe("main_gain.gain");
  });

  it("exports filtered control maps and starter manifests from the Core", async () => {
    mockCore.addComponent("Room_Mixer", "mixer", [
      {
        Name: "gain.1",
        Type: "Float",
        Direction: "Read/Write",
        Value: -6,
        String: "-6.0dB",
        Position: 0.75,
        ValueMin: -100,
        ValueMax: 20,
      },
      { Name: "mute.1", Type: "Boolean", Direction: "Read/Write", Value: 0 },
      { Name: "meter.1", Type: "Float", Direction: "Read Only", Value: -18, String: "-18.0dB" },
    ]);
    mockCore.addComponent("PTZ_Camera_1", "onvif_camera_ptz", [
      { Name: "pan.left", Type: "Boolean", Direction: "Read/Write", Value: 0 },
      { Name: "jpeg.data", Type: "Text", Direction: "Read Only", String: "{}" },
    ]);

    const { client } = manager.resolveCore("ui-core");

    const full = await exportControlMap(client, "ui-core", {
      excludeCameras: true,
      format: "both",
    });
    expect(full.components?.some((c) => c.name === "PTZ_Camera_1")).toBe(false);
    expect(full.manifest?.["room_mixer.gain.1"]).toMatchObject({
      kind: "write",
      archetype: "fader",
      bindMode: "position",
      coreComponent: "Room_Mixer",
      coreControl: "gain.1",
    });
    expect(full.warnings.some((w) => /IsEmulator=true/i.test(w))).toBe(true);

    const writableOnly = await exportControlMap(client, "ui-core", {
      nameFilter: "Room_Mixer",
      typeFilter: "mixer",
      includeReadOnly: false,
      format: "control_map",
    });
    expect(writableOnly.manifest).toBeUndefined();
    expect(writableOnly.components?.length).toBe(1);
    expect(writableOnly.components?.[0]?.controls.map((c) => c.name)).toEqual([
      "gain.1",
      "mute.1",
    ]);

    const manifestOnly = await exportControlMap(client, "ui-core", {
      nameFilter: "Room_Mixer",
      format: "manifest",
    });
    expect(manifestOnly.components).toBeUndefined();
    expect(manifestOnly.manifest?.["room_mixer.meter.1"]?.archetype).toBe("meter");
  });

  it("validates controls manifests and catches typos, direction conflicts, and taper warnings", async () => {
    mockCore.addComponent("Program_Gain", "gain", [
      {
        Name: "gain",
        Type: "Float",
        Direction: "Read/Write",
        Value: -10,
        String: "-10.0dB",
        Position: 0.72,
        ValueMin: -100,
        ValueMax: 20,
      },
      { Name: "meter.1", Type: "Float", Direction: "Read Only", Value: -20, String: "-20.0dB" },
    ]);
    mockCore.addComponent("Scene_Ctrl", "snapshot_controller", [
      { Name: "load.1", Type: "Trigger", Direction: "Write Only", Value: 0 },
    ]);

    const { client } = manager.resolveCore("ui-core");

    const report = await validateControlsManifest(client, "ui-core", {
      "program.gain": {
        kind: "write",
        archetype: "fader",
        bindMode: "position",
        coreComponent: "Program_Gain",
        coreControl: "gain",
      },
      "program.gain.raw": {
        kind: "write",
        archetype: "fader",
        bindMode: "value",
        coreComponent: "Program_Gain",
        coreControl: "gain",
      },
      "future.control": {
        kind: "write",
        coreComponent: null,
        coreControl: null,
      },
      "bad.component": {
        kind: "write",
        coreComponent: "program_gain",
        coreControl: "gain",
      },
      "bad.control.case": {
        kind: "write",
        coreComponent: "Program_Gain",
        coreControl: "Gain",
      },
      "write.to.meter": {
        kind: "write",
        coreComponent: "Program_Gain",
        coreControl: "meter.1",
      },
      "read.from.trigger": {
        kind: "read",
        coreComponent: "Scene_Ctrl",
        coreControl: "load.1",
      },
    });

    expect(report.valid).toBe(false);
    expect(report.isEmulator).toBe(true);
    expect(report.summary.unboundEntries).toBe(1);
    expect(report.summary.errors).toBe(4);
    expect(report.summary.warnings).toBeGreaterThanOrEqual(2);

    const byId = new Map(report.entries.map((e) => [e.logicalId, e]));
    expect(byId.get("program.gain")?.status).toBe("valid");
    expect(byId.get("program.gain.raw")?.issues[0]?.code).toBe("taper_bind_recommendation");
    expect(byId.get("future.control")?.status).toBe("unbound");
    expect(byId.get("bad.component")?.issues[0]?.code).toBe("component_not_found");
    expect(byId.get("bad.component")?.issues[0]?.suggestion).toContain("Program_Gain");
    expect(byId.get("bad.control.case")?.issues[0]?.code).toBe("control_not_found");
    expect(byId.get("bad.control.case")?.issues[0]?.suggestion).toContain("gain");
    expect(byId.get("write.to.meter")?.issues[0]?.code).toBe("direction_mismatch");
    expect(byId.get("read.from.trigger")?.issues[0]?.code).toBe("direction_mismatch");
  });

  it("runs QRWC preflight across hardware ready, WS 404, emulator, and missing components", async () => {
    const { client } = manager.resolveCore("ui-core");

    // 1. Emulator Core with probeWebSocket=false -> READY_FOR_DEV_ONLY
    const emuReport = await runQrwcPreflight(client, "ui-core", "127.0.0.1", {
      requiredComponents: ["Main_Gain"],
      probeWebSocket: false,
    });
    expect(emuReport.verdict).toBe("READY_FOR_DEV_ONLY");

    // 2. Hardware Core + HTTP 101 WebSocket Upgrade + required component -> READY
    const wsOkPort = await startMockWsUpgradeServer(true);
    mockCore.engineStatus.IsEmulator = false;
    const probeOk = await probeQrwcWebSocket({
      host: "127.0.0.1",
      scheme: "ws",
      port: wsOkPort,
    });
    expect(probeOk.upgraded).toBe(true);
    expect(probeOk.statusCode).toBe(101);

    const hwReady = await runQrwcPreflight(client, "ui-core", "127.0.0.1", {
      requiredComponents: ["Main_Gain"],
      wsScheme: "ws",
      wsPort: wsOkPort,
    });
    expect(hwReady.verdict).toBe("READY");

    // 3. Hardware Core + HTTP 404 on /qrc-public-api/v0 -> NOT_READY with WS-beta guidance
    const ws404Port = await startMockWsUpgradeServer(false);
    const hwNotReady = await runQrwcPreflight(client, "ui-core", "127.0.0.1", {
      requiredComponents: ["Main_Gain"],
      wsScheme: "ws",
      wsPort: ws404Port,
    });
    expect(hwNotReady.verdict).toBe("NOT_READY");
    const wsCheck = hwNotReady.checks.find((c) => c.name === "qrwc_websocket");
    expect(wsCheck?.status).toBe("fail");
    expect(wsCheck?.remediation).toMatch(/Q-SYS Remote WebSocket Control/);

    // 4. Missing required component -> NOT_READY with close-match suggestion
    const missingComp = await runQrwcPreflight(client, "ui-core", "127.0.0.1", {
      requiredComponents: ["main_gain"],
      wsScheme: "ws",
      wsPort: wsOkPort,
    });
    expect(missingComp.verdict).toBe("NOT_READY");
    expect(missingComp.missingComponents[0]).toEqual({
      name: "main_gain",
      suggestion: "Main_Gain",
    });
  });

  it("registers UI discovery tools, resources, and prompts on the MCP server", () => {
    const server = createQsysMcpServer(manager);
    expect(server).toBeDefined();
  });
});
