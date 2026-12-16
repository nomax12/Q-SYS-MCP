import http from "node:http";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { MockQsysCore } from "../src/mock/mockCore.js";
import { CoreManager } from "../src/qrc/manager.js";
import { RoomRegistry } from "../src/rooms/roomRegistry.js";
import { AlertWebhookManager, type AlertEventPayload } from "../src/alerts/webhookMonitor.js";
import { auditQsysDesignXml } from "../src/diagnostics/designAuditor.js";
import { QsysStatusCode } from "../src/qrc/types.js";

describe("Room Aliasing, Proactive Fault Webhooks & Offline .qsys Design Auditor", () => {
  let mockCore: MockQsysCore;
  let manager: CoreManager;

  beforeEach(async () => {
    mockCore = new MockQsysCore({ injectInitialIssues: false });
    await mockCore.start(0);
    manager = new CoreManager();
    await manager.connect({ id: "main-core", host: "127.0.0.1", port: mockCore.port });
  });

  afterEach(async () => {
    await manager.disconnect();
    await mockCore.stop();
  });

  it("resolves room aliases and controls volume, mute, and display power by friendly name", async () => {
    const rooms = new RoomRegistry();
    rooms.upsert({
      name: "Boardroom",
      aliases: ["Conference Room A"],
      coreId: "main-core",
      volumeComponent: "Main_Gain",
      volumeControl: "gain",
      muteComponent: "Main_Gain",
      muteControl: "mute",
      powerComponent: "Display_Sony_BRAVIA",
      powerControl: "Power",
    });

    const result = await rooms.controlRoom(manager, {
      room: "Conference Room A",
      volumeDb: -18,
      mute: true,
      power: false,
    });

    expect(result.room).toBe("Boardroom");
    expect(result.applied.length).toBe(3);

    const { client } = manager.resolveCore("main-core");
    const gain = await client.getComponentValues("Main_Gain", ["gain", "mute"]);
    expect(gain.Controls[0]?.Value).toBe(-18);
    expect(gain.Controls[1]?.Value).toBe(1);
  });

  it("dispatches fault and recovery webhooks with cooldown deduplication", async () => {
    const received: AlertEventPayload[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as AlertEventPayload);
        res.writeHead(200);
        res.end("ok");
      });
    });

    const port = await new Promise<number>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        resolve(typeof addr === "object" && addr ? addr.port : 0);
      });
    });

    try {
      const alerts = new AlertWebhookManager();
      alerts.addWebhook({
        id: "ha-hook",
        url: `http://127.0.0.1:${port}/webhook`,
        cooldownMs: 60_000,
        notifyOnRecovery: true,
      });

      const faultStatus = {
        Platform: "Core 110f",
        State: "Active",
        DesignName: "Boardroom",
        DesignCode: "D1",
        IsRedundant: false,
        IsEmulator: false,
        Status: { Code: QsysStatusCode.Missing, String: "Missing - NV32H" },
      };

      // First fault fires webhook
      await alerts.handleEngineStatus("main-core", "127.0.0.1", faultStatus);
      // Duplicate fault within cooldown is suppressed
      await alerts.handleEngineStatus("main-core", "127.0.0.1", faultStatus);
      // Recovery fires recovery webhook
      await alerts.handleEngineStatus("main-core", "127.0.0.1", {
        ...faultStatus,
        Status: { Code: QsysStatusCode.OK, String: "OK" },
      });

      expect(received.length).toBe(2);
      expect(received[0]?.event).toBe("qsys_fault");
      expect(received[0]?.statusLabel).toBe("Missing");
      expect(received[1]?.event).toBe("qsys_recovery");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("audits Q-SYS design XML and flags components missing CodeName or ScriptAccess", () => {
    const sampleXml = `
      <Design Name="Conference_Hall">
        <Component Name="Gain 1" Type="gain" CodeName="Main_Gain" ScriptAccess="External" />
        <Component Name="Amp 1" Type="amplifier_cxq" CodeName="Amp_Lobby" ScriptAccess="None" />
        <Component Name="Mixer 1" Type="mixer" ScriptAccess="Script" />
      </Design>
    `;

    const report = auditQsysDesignXml(sampleXml, "Conference_Hall.qsys");
    expect(report.designName).toBe("Conference_Hall");
    expect(report.totalComponents).toBe(3);
    expect(report.qrcAccessibleCount).toBe(1);
    expect(report.inaccessibleCount).toBe(2);
    expect(report.components[1]?.issue).toMatch(/ScriptAccess="None"/);
    expect(report.components[2]?.issue).toMatch(/Missing CodeName/);
  });
});
