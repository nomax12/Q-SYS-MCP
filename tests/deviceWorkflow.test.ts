import net from "node:net";
import http from "node:http";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  fetchDeviceDocs,
  luaPatternToRegExp,
  testDeviceProtocol,
} from "../src/plugins/protocolTester.js";
import {
  generateDynamicHostQplug,
  manageDynamicDevice,
} from "../src/plugins/dynamicHost.js";
import { validateQplug } from "../src/plugins/qplugGenerator.js";
import { MockQsysCore } from "../src/mock/mockCore.js";
import { CoreManager } from "../src/qrc/manager.js";
import { QsysStatusCode } from "../src/qrc/types.js";

describe("Live Device Protocol Tester, Doc Fetcher & Dynamic Device Host", () => {
  let tcpServer: net.Server;
  let tcpPort: number;
  let httpServer: http.Server;
  let httpPort: number;

  beforeEach(async () => {
    // Mock Sony BRAVIA-like TCP device
    tcpServer = net.createServer((socket) => {
      socket.on("data", (chunk) => {
        const msg = chunk.toString("utf8").trim();
        if (msg.startsWith("*SEPOWR")) {
          socket.write("*SAPOWR0000000000000001\n");
        } else {
          socket.write("OK\n");
        }
      });
    });
    await new Promise<void>((resolve) => {
      tcpServer.listen(0, "127.0.0.1", () => {
        const addr = tcpServer.address();
        tcpPort = typeof addr === "object" && addr ? addr.port : 0;
        resolve();
      });
    });

    // Mock HTTP device + HTML doc page
    httpServer = http.createServer((req, res) => {
      if (req.url === "/docs") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<html><body><script>evil()</script><h1>API Docs</h1><p>GET /api/power returns PWR=1</p></body></html>");
        return;
      }
      if (req.url === "/api/power") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ power: "on", code: 1 }));
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });
    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => {
        const addr = httpServer.address();
        httpPort = typeof addr === "object" && addr ? addr.port : 0;
        resolve();
      });
    });
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => tcpServer.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it("tests live TCP and HTTP device protocols and validates Lua responsePatterns", async () => {
    const regex = luaPatternToRegExp("%*SAPOWR0+(%d)");
    expect("*SAPOWR0000000000000001".match(regex)?.[1]).toBe("1");

    const tcpReport = await testDeviceProtocol({
      protocol: "tcp",
      host: "127.0.0.1",
      port: tcpPort,
      lineEnding: "\\n",
      commands: [
        {
          name: "QueryPower",
          command: "*SEPOWR################",
          responsePattern: "%*SAPOWR0+(%d)",
        },
      ],
    });
    expect(tcpReport.allSucceeded).toBe(true);
    expect(tcpReport.results[0]?.capturedValue).toBe("1");

    const httpReport = await testDeviceProtocol({
      protocol: "http",
      host: "127.0.0.1",
      port: httpPort,
      commands: [
        {
          name: "GetPower",
          httpMethod: "GET",
          httpPath: "/api/power",
          responsePattern: '"power":"(%a+)"',
        },
      ],
    });
    expect(httpReport.allSucceeded).toBe(true);
    expect(httpReport.results[0]?.capturedValue).toBe("on");
  });

  it("fetches and cleans HTML documentation from a URL", async () => {
    const doc = await fetchDeviceDocs({ url: `http://127.0.0.1:${httpPort}/docs` });
    expect(doc.text).toContain("API Docs");
    expect(doc.text).toContain("GET /api/power");
    expect(doc.text).not.toContain("evil()");
  });

  it("generates a valid Dynamic Device Host .qplug and manages devices live over QRC", async () => {
    const hostPlug = generateDynamicHostQplug();
    const validation = validateQplug(hostPlug.source);
    expect(validation.valid).toBe(true);
    expect(validation.errors).toEqual([]);

    const mockCore = new MockQsysCore({ injectInitialIssues: false });
    mockCore.addComponent("MCP_Dynamic_Host", "plugin_mcp_dynamic_host", [
      { Name: "Status", Type: "Status", Value: QsysStatusCode.OK, String: "Ready" },
      { Name: "DeviceRegistryJson", Type: "Text", String: "[]" },
      { Name: "CommandJson", Type: "Text", String: "" },
      { Name: "LastResponseJson", Type: "Text", String: '{"deviceId":"tv-1","data":"OK"}' },
      { Name: "DeviceStatusesJson", Type: "Text", String: '{"tv-1":{"state":"ok"}}' },
    ]);
    await mockCore.start(0);

    const manager = new CoreManager();
    await manager.connect({ id: "core1", host: "127.0.0.1", port: mockCore.port });

    try {
      await manageDynamicDevice(manager, {
        coreId: "core1",
        action: "upsert",
        device: {
          id: "tv-1",
          name: "Boardroom TV",
          protocol: "tcp",
          host: "192.168.1.90",
          port: 20060,
        },
      });

      const list = (await manageDynamicDevice(manager, {
        coreId: "core1",
        action: "list",
      })) as { count: number; devices: Array<{ id: string }> };
      expect(list.count).toBe(1);
      expect(list.devices[0]?.id).toBe("tv-1");

      const statuses = (await manageDynamicDevice(manager, {
        coreId: "core1",
        action: "get_statuses",
      })) as { statuses: Record<string, { state: string }> };
      expect(statuses.statuses["tv-1"]?.state).toBe("ok");

      await manageDynamicDevice(manager, {
        coreId: "core1",
        action: "remove",
        deviceId: "tv-1",
      });
      const afterRemove = (await manageDynamicDevice(manager, {
        coreId: "core1",
        action: "list",
      })) as { count: number };
      expect(afterRemove.count).toBe(0);
    } finally {
      await manager.disconnect();
      await mockCore.stop();
    }
  });
});
