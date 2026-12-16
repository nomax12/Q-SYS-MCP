import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MockQsysCore } from "../src/mock/mockCore.js";
import { CoreManager } from "../src/qrc/manager.js";
import { RoomRegistry } from "../src/rooms/roomRegistry.js";
import { AlertWebhookManager, type AlertEventPayload } from "../src/alerts/webhookMonitor.js";
import { auditQsysDesignFile, auditQsysDesignXml } from "../src/diagnostics/designAuditor.js";
import {
  paCancelPage,
  paGetConfig,
  paStartPage,
  paStopPage,
  paSubmitPage,
} from "../src/qrc/parapi.js";
import { createQsysMcpServer } from "../src/server.js";
import { QsysStatusCode } from "../src/qrc/types.js";

describe("Room Aliasing, PARAPI, Proactive Fault Webhooks & Offline .qsys Design Auditor", () => {
  let mockCore: MockQsysCore;
  let manager: CoreManager;
  let tempDir: string | undefined;

  beforeEach(async () => {
    mockCore = new MockQsysCore({ injectInitialIssues: false });
    await mockCore.start(0);
    manager = new CoreManager();
    await manager.connect({ id: "main-core", host: "127.0.0.1", port: mockCore.port });
  });

  afterEach(async () => {
    delete process.env.QSYS_PA_MIN_PRIORITY;
    delete process.env.QSYS_PA_ALLOW_EMERGENCY;
    delete process.env.QSYS_ALLOW_PRIVATE_WEBHOOKS;
    delete process.env.QSYS_DESIGNS_DIR;
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
    await manager.disconnect();
    await mockCore.stop();
  });

  it("resolves room aliases, records reversible audit entries with batchId, and rolls back cleanly", async () => {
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
    expect(result.batchId).toMatch(/^room-batch-/);
    expect(result.applied.length).toBe(3);

    const { client } = manager.resolveCore("main-core");
    const gain = await client.getComponentValues("Main_Gain", ["gain", "mute"]);
    expect(gain.Controls[0]?.Value).toBe(-18);
    expect(gain.Controls[1]?.Value).toBe(1);

    // Roll back the entire room control batch using CoreManager.rollback
    const rb = await manager.rollback({ coreId: "main-core", batchId: result.batchId });
    expect(rb.rolledBack.length).toBe(3);
    expect(rb.skipped.length).toBe(0);

    const restoredGain = await client.getComponentValues("Main_Gain", ["gain", "mute"]);
    expect(restoredGain.Controls[0]?.Value).toBe(-12);
    expect(restoredGain.Controls[1]?.Value).toBe(0);
    const restoredDisplay = await client.getComponentValues("Display_Sony_BRAVIA", ["Power"]);
    expect(restoredDisplay.Controls[0]?.Value).toBe(1);
  });

  it("supports PARAPI PA.GetConfig, PA.PageSubmit (Station/message/zones validation), PA.PageStart/Stop/Cancel, and priority guardrails", async () => {
    const { client } = manager.resolveCore("main-core");

    const cfg = (await paGetConfig(client)) as {
      Priorities: unknown[];
      Zones: Array<{ Zone: number; Name: string }>;
    };
    expect(cfg.Zones.length).toBeGreaterThan(0);
    expect(cfg.Priorities.length).toBeGreaterThan(0);

    // Safety guardrails: missing targets, missing station for live, missing message for message, and priority floor
    await expect(
      paSubmitPage(client, { mode: "message", message: "chime.wav", priority: 3 })
    ).rejects.toThrow(/zones.*zoneTags/i);
    await expect(
      paSubmitPage(client, { mode: "message", zones: [1], priority: 3 })
    ).rejects.toThrow(/message/i);
    await expect(
      paSubmitPage(client, { mode: "live", zones: ["Lobby"], priority: 3 })
    ).rejects.toThrow(/station/i);
    await expect(
      paSubmitPage(client, { mode: "message", zones: [1], message: "alert.wav", priority: 1 })
    ).rejects.toThrow(/Safety guardrail/i);

    // Allow Emergency priority 1 when configured
    process.env.QSYS_PA_MIN_PRIORITY = "2";
    process.env.QSYS_PA_ALLOW_EMERGENCY = "true";
    const livePage = await paSubmitPage(client, {
      mode: "live",
      station: 1,
      zones: ["Lobby", 2],
      priority: 1,
      start: false,
    });
    expect(livePage.PageID).toBeGreaterThan(0);

    await paStartPage(client, livePage.PageID);
    await paStopPage(client, livePage.PageID);
    await paCancelPage(client, livePage.PageID);

    delete process.env.QSYS_PA_ALLOW_EMERGENCY;
    delete process.env.QSYS_PA_MIN_PRIORITY;

    // Verify MCP tool wrappers record PA audit log entries
    const mcpServer = createQsysMcpServer(manager);
    const mcpClient = new Client({ name: "pa-test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcpServer.connect(st), mcpClient.connect(ct)]);

    try {
      const submitRes = await mcpClient.callTool({
        name: "qsys_pa_submit_page",
        arguments: {
          coreId: "main-core",
          mode: "message",
          zones: [1],
          priority: 3,
          message: "Messages/welcome.wav",
          start: false,
        },
      });
      expect(submitRes.isError).toBeFalsy();
      const submitJson = JSON.parse((submitRes.content as Array<{ text: string }>)[0]!.text) as {
        PageID: number;
      };

      const startRes = await mcpClient.callTool({
        name: "qsys_pa_control_page",
        arguments: {
          coreId: "main-core",
          action: "start",
          pageId: submitJson.PageID,
        },
      });
      expect(startRes.isError).toBeFalsy();

      const paAudits = manager.getAuditLog("main-core").filter((a) => a.action === "pa_page");
      expect(paAudits.length).toBe(2);
    } finally {
      await mcpClient.close();
      await mcpServer.close();
    }
  });

  it("dispatches transition-only fault/recovery webhooks, shares singletons across sessions, redacts secrets, and re-attaches on reconnect", async () => {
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
      // Blocks private/loopback and cloud metadata URLs by default
      const strictAlerts = new AlertWebhookManager();
      expect(() =>
        strictAlerts.addWebhook({ id: "bad-loopback", url: `http://127.0.0.1:${port}/webhook` })
      ).toThrow(/SSRF guard/i);
      expect(() =>
        strictAlerts.addWebhook({
          id: "bad-meta",
          url: "http://169.254.169.254/latest/meta-data/",
        })
      ).toThrow(/SSRF guard/i);

      const alerts = new AlertWebhookManager({ allowPrivateUrls: true });
      alerts.bindManager(manager);
      alerts.addWebhook({
        id: "ha-hook",
        url: `http://127.0.0.1:${port}/webhook`,
        headers: { Authorization: "Bearer super-secret-token" },
        cooldownMs: 0,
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

      // First fault transition fires webhook
      await alerts.handleEngineStatus("main-core", "127.0.0.1", faultStatus);
      // Routine identical fault poll must NOT re-fire even with cooldownMs: 0 unless repeatIntervalMs is opted in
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

      // Reconnecting Core auto-attaches via CoreManager.onCoreRegistered so unsolicited fault still delivers
      mockCore.engineStatus = {
        ...mockCore.engineStatus,
        Status: { Code: QsysStatusCode.Fault, String: "Amp thermal fault" },
      };
      await manager.connect({ id: "main-core", host: "127.0.0.1", port: mockCore.port });
      await new Promise((r) => setTimeout(r, 40));
      expect(received.length).toBe(3);
      expect(received[2]?.event).toBe("qsys_fault");
      expect(received[2]?.statusLabel).toBe("Fault");

      // Singleton instances shared across separate HTTP sessions & header secrets redacted
      const sharedRooms = new RoomRegistry();
      const s1 = createQsysMcpServer(manager, { rooms: sharedRooms, alerts });
      const s2 = createQsysMcpServer(manager, { rooms: sharedRooms, alerts });
      const c1 = new Client({ name: "c1", version: "1.0.0" });
      const c2 = new Client({ name: "c2", version: "1.0.0" });
      const [ct1, st1] = InMemoryTransport.createLinkedPair();
      const [ct2, st2] = InMemoryTransport.createLinkedPair();
      await Promise.all([
        s1.connect(st1),
        c1.connect(ct1),
        s2.connect(st2),
        c2.connect(ct2),
      ]);

      try {
        process.env.QSYS_ALLOW_PRIVATE_WEBHOOKS = "true";
        await c1.callTool({
          name: "qsys_configure_alert_webhook",
          arguments: {
            action: "add",
            id: "slack-hook",
            url: `http://127.0.0.1:${port}/webhook`,
            headers: { Authorization: "Bearer slack-token" },
          },
        });
        const listRes = await c2.callTool({
          name: "qsys_configure_alert_webhook",
          arguments: { action: "list" },
        });
        const parsed = JSON.parse(
          (listRes.content as Array<{ text: string }>)[0]!.text
        ) as { webhooks: Array<{ id: string; headers?: Record<string, string> }> };
        const slack = parsed.webhooks.find((w) => w.id === "slack-hook");
        expect(slack).toBeDefined();
        expect(slack?.headers?.Authorization).toBe("***REDACTED***");
      } finally {
        await c1.close();
        await c2.close();
        await s1.close();
        await s2.close();
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("audits Q-SYS design XML, detects binary .qsys containers, and sandboxes filePath to QSYS_DESIGNS_DIR", () => {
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

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "qsys-designs-"));
    const designsDir = path.join(tempDir, "designs");
    fs.mkdirSync(designsDir, { recursive: true });
    fs.writeFileSync(path.join(designsDir, "valid.xml"), sampleXml, "utf8");
    fs.writeFileSync(
      path.join(designsDir, "binary.qsys"),
      Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01, 0x02])
    );
    fs.writeFileSync(path.join(tempDir, "outside.xml"), sampleXml, "utf8");

    process.env.QSYS_DESIGNS_DIR = designsDir;
    const diskReport = auditQsysDesignFile("valid.xml");
    expect(diskReport.totalComponents).toBe(3);
    expect(() => auditQsysDesignFile("binary.qsys")).toThrow(/binary\/compressed\/encrypted/i);
    expect(() => auditQsysDesignFile("../outside.xml")).toThrow(/Access denied/i);
  });
});
