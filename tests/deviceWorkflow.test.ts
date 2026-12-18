import net from "node:net";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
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
import { safeWritePath } from "../src/tools/pluginTools.js";
import { createQsysMcpServer } from "../src/server.js";
import { MockQsysCore } from "../src/mock/mockCore.js";
import { CoreManager } from "../src/qrc/manager.js";
import { QsysStatusCode } from "../src/qrc/types.js";

describe("Live Device Protocol Tester, Doc Fetcher & Dynamic Device Host", () => {
  let tcpServer: net.Server;
  let tcpPort: number;
  let httpServer: http.Server;
  let httpPort: number;
  let tempDir: string | undefined;

  beforeEach(async () => {
    // Mock Sony BRAVIA-like TCP device
    tcpServer = net.createServer((socket) => {
      socket.on("data", (chunk) => {
        const msg = chunk.toString("utf8").trim();
        if (msg.startsWith("*SEPOWR")) {
          socket.write("*SAPOWR0000000000000001\n");
        } else {
          socket.write(`ECHO:${msg}\n`);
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

    // Mock HTTP device + HTML doc page + redirect/oversize/reset test endpoints
    httpServer = http.createServer((req, res) => {
      if (req.url === "/docs") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(
          "<html><body><script>evil()</script><h1>API Docs</h1><p>GET /api/power returns PWR=1</p></body></html>"
        );
        return;
      }
      if (req.url === "/redirect-docs") {
        res.writeHead(301, { Location: "/docs" });
        res.end();
        return;
      }
      if (req.url === "/redirect-metadata") {
        res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" });
        res.end();
        return;
      }
      if (req.url === "/oversize") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("A".repeat(10_000));
        return;
      }
      if (req.url === "/reset") {
        res.writeHead(200, { "Content-Type": "text/plain", "Content-Length": "1000" });
        res.write("partial");
        res.socket?.destroy();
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
    delete process.env.QSYS_DOCS_DIR;
    delete process.env.QSYS_OUTPUT_DIR;
    delete process.env.QSYS_ALLOW_DEVICE_TESTS;
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      tempDir = undefined;
    }
    await new Promise<void>((resolve) => tcpServer.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  it("tests live TCP and HTTP device protocols and supports connection reuse", async () => {
    const tcpReport = await testDeviceProtocol({
      protocol: "tcp",
      host: "127.0.0.1",
      port: tcpPort,
      lineEnding: "\\n",
      reuseConnection: true,
      commands: [
        {
          name: "QueryPower",
          command: "*SEPOWR################",
          responsePattern: "%*SAPOWR0+(%d)",
        },
        {
          name: "EchoHex",
          command: "HEX=1A2F",
          responsePattern: "HEX=([0-9A-F]+)",
        },
      ],
    });
    expect(tcpReport.allSucceeded).toBe(true);
    expect(tcpReport.results[0]?.capturedValue).toBe("1");
    expect(tcpReport.results[1]?.capturedValue).toBe("1A2F");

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

  it("accurately converts Lua patterns including character classes, %l/%u/%p, and non-greedy '-' ", () => {
    expect("*SAPOWR0000000000000001".match(luaPatternToRegExp("%*SAPOWR0+(%d)"))?.[1]).toBe("1");
    expect("addr=1A2F".match(luaPatternToRegExp("=([0-9A-F]+)"))?.[1]).toBe("1A2F");
    expect("OK,123\r\n".match(luaPatternToRegExp("([^,\r\n]+)"))?.[1]).toBe("OK");
    expect("OK,123".match(luaPatternToRegExp(",([^,\r\n]+)"))?.[1]).toBe("123");
    expect("ABC-def!".match(luaPatternToRegExp("(%u+)-(%l+)(%p)"))?.slice(1)).toEqual([
      "ABC",
      "def",
      "!",
    ]);
    expect("<b>one</b><b>two</b>".match(luaPatternToRegExp("<b>(.-)</b>"))?.[1]).toBe("one");
    expect("id:dev_01-a ".match(luaPatternToRegExp("id:([%d%a_-]+)"))?.[1]).toBe("dev_01-a");
  });

  it("fetches docs cleanly and enforces SSRF, redirect, byte-cap, reset, and filePath sandbox guards", async () => {
    const doc = await fetchDeviceDocs({
      url: `http://127.0.0.1:${httpPort}/docs`,
      allowPrivateHosts: true,
    });
    expect(doc.text).toContain("API Docs");
    expect(doc.text).toContain("GET /api/power");
    expect(doc.text).not.toContain("evil()");

    // Blocks loopback by default & cloud metadata always
    await expect(fetchDeviceDocs({ url: `http://127.0.0.1:${httpPort}/docs` })).rejects.toThrow(
      /SSRF guard/i
    );
    await expect(
      fetchDeviceDocs({ url: "http://169.254.169.254/latest/meta-data/", allowPrivateHosts: true })
    ).rejects.toThrow(/SSRF guard/i);

    // Follows valid 301 redirect, rejects 302 redirect to metadata IP
    const redirected = await fetchDeviceDocs({
      url: `http://127.0.0.1:${httpPort}/redirect-docs`,
      allowPrivateHosts: true,
    });
    expect(redirected.text).toContain("API Docs");
    await expect(
      fetchDeviceDocs({
        url: `http://127.0.0.1:${httpPort}/redirect-metadata`,
        allowPrivateHosts: true,
      })
    ).rejects.toThrow(/SSRF guard/i);

    // Caps streaming download bytes at maxChars * 4
    const capped = await fetchDeviceDocs({
      url: `http://127.0.0.1:${httpPort}/oversize`,
      maxChars: 500,
      allowPrivateHosts: true,
    });
    expect(capped.truncated).toBe(true);
    expect(capped.text.length).toBe(500);

    // Handles mid-stream socket reset without crashing
    await expect(
      fetchDeviceDocs({
        url: `http://127.0.0.1:${httpPort}/reset`,
        allowPrivateHosts: true,
      })
    ).rejects.toThrow(/aborted|prematurely|stream error|ECONNRESET|socket hang up/i);

    // Sandboxes filePath to QSYS_DOCS_DIR
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "qsys-docs-"));
    const docsDir = path.join(tempDir, "docs");
    fs.mkdirSync(docsDir, { recursive: true });
    fs.writeFileSync(path.join(docsDir, "sony.md"), "# Sony Protocol\n*SCPOWR", "utf8");
    fs.writeFileSync(path.join(tempDir, "secret.txt"), "top-secret", "utf8");
    process.env.QSYS_DOCS_DIR = docsDir;

    const localDoc = await fetchDeviceDocs({ filePath: "sony.md" });
    expect(localDoc.text).toContain("Sony Protocol");
    await expect(fetchDeviceDocs({ filePath: "../secret.txt" })).rejects.toThrow(/Access denied/i);
  });

  it("validates Dynamic Host .qplug inputs, generates DecodeEol/polling/startup-sync, and validates safeWritePath", () => {
    expect(() => generateDynamicHostQplug({ version: '1.0", bad="true' })).toThrow(
      /Invalid plugin version/i
    );
    expect(() => generateDynamicHostQplug({ pluginId: 'id"\nmalicious()' })).toThrow(
      /Invalid pluginId/i
    );

    const hostPlug = generateDynamicHostQplug({ version: "1.2.3.4" });
    const validation = validateQplug(hostPlug.source);
    expect(validation.valid).toBe(true);
    expect(validation.errors).toEqual([]);
    expect(validation.warnings).toEqual([]);
    expect(hostPlug.source).toContain("local function DecodeEol(le, fallback)");
    expect(hostPlug.source).toContain('if le == "\\\\r\\\\n" or le == "\\r\\n" then return "\\r\\n"');
    expect(hostPlug.source).toContain('SyncRegistry(Controls["DeviceRegistryJson"].String)');
    expect(hostPlug.source).toContain("Timer.New()");
    expect(hostPlug.source).toContain("dev.commands[req.command]");
    expect(hostPlug.source).toContain('if req.op == "upsert"');
    expect(hostPlug.source).toContain('if req.op == "remove"');

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "qsys-out-"));
    process.env.QSYS_OUTPUT_DIR = tempDir;
    expect(safeWritePath("sub/host.qplug")).toBe(path.join(tempDir, "sub", "host.qplug"));
    expect(() => safeWritePath("../escape.qplug")).toThrow(/Access denied/i);
    expect(() => safeWritePath("bad.lua")).toThrow(/Invalid output file extension/i);
  });

  it("manages dynamic devices via CommandJson/audit log and blocks readOnly writes and protocol tests", async () => {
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
    await manager.connect({ id: "ro-core", host: "127.0.0.1", port: mockCore.port, readOnly: true });

    const mcpServer = createQsysMcpServer(manager);
    const mcpClient = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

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

      // readOnly Core rejects dynamic device writes
      await expect(
        manageDynamicDevice(manager, {
          coreId: "ro-core",
          action: "upsert",
          device: {
            id: "tv-2",
            name: "Blocked",
            protocol: "tcp",
            host: "192.168.1.91",
            port: 20060,
          },
        })
      ).rejects.toThrow(/read-only mode/i);

      // readOnly Core rejects qsys_test_device_protocol unless QSYS_ALLOW_DEVICE_TESTS=true
      const blockedTest = await mcpClient.callTool({
        name: "qsys_test_device_protocol",
        arguments: {
          coreId: "ro-core",
          protocol: "tcp",
          host: "127.0.0.1",
          port: tcpPort,
          commands: [{ name: "Ping", command: "PING" }],
        },
      });
      expect(blockedTest.isError).toBe(true);

      // Writable Core allows qsys_test_device_protocol and records audit entry
      const okTest = await mcpClient.callTool({
        name: "qsys_test_device_protocol",
        arguments: {
          coreId: "core1",
          protocol: "tcp",
          host: "127.0.0.1",
          port: tcpPort,
          commands: [{ name: "Ping", command: "PING" }],
        },
      });
      expect(okTest.isError).toBeFalsy();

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

      const audits = manager.getAuditLog("core1");
      expect(audits.some((e) => e.action === "dynamic_device")).toBe(true);
      expect(audits.some((e) => e.action === "protocol_test")).toBe(true);
    } finally {
      await mcpClient.close();
      await mcpServer.close();
      await manager.disconnect();
      await mockCore.stop();
    }
  });
});
