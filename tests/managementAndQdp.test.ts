import http from "node:http";
import dgram from "node:dgram";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CoreManagerApiClient } from "../src/management/coreManagerApi.js";
import { resolveApiClient } from "../src/tools/managementTools.js";
import { CoreManager } from "../src/qrc/manager.js";
import { createQsysMcpServer } from "../src/server.js";
import {
  parseQdpPacket,
  reconcileQdpWithMissingComponents,
  scanQdpDevices,
} from "../src/discovery/qdpScanner.js";

describe("Core Manager REST API Client (/api/v0)", () => {
  let server: http.Server;
  let port: number;
  let activeToken = "tok-initial";
  let idMode = false;
  let playlists: Array<{ id: string; name: string; media: Array<{ path: string }> }> = [];
  let lastCreatePlaylistBody: unknown = null;

  beforeEach(async () => {
    activeToken = "tok-initial";
    idMode = false;
    lastCreatePlaylistBody = null;
    playlists = [{ id: "pl-1", name: "Lobby Music", media: [{ path: "Audio/lobby.mp3" }] }];

    server = http.createServer((req, res) => {
      // Q-SYS enforces HTTP Host header (406 if absent)
      if (!req.headers.host) {
        res.writeHead(406);
        res.end("Not Acceptable");
        return;
      }

      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw ? JSON.parse(raw) : undefined;
        const url = req.url ?? "/";

        if (url === "/api/v0/cores/self/access_mode" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ access_mode: "protected" }));
          return;
        }

        if (url === "/api/v0/logon" && req.method === "POST") {
          if (body?.username === "admin" && body?.password === "secret") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ token: activeToken }));
            return;
          }
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid credentials" }));
          return;
        }

        if (url === "/api/v0/logon" && req.method === "DELETE") {
          res.writeHead(204);
          res.end();
          return;
        }

        // Auth check for protected endpoints
        if (req.headers.authorization !== `Bearer ${activeToken}`) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Unauthorized" }));
          return;
        }

        if (url === "/api/v0/reset-mid-stream") {
          res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "500" });
          res.write('{"partial":');
          res.socket?.destroy();
          return;
        }

        if (url === "/api/v0/cores/self" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ name: "Core-110f-Lab", model: "Core 110f", firmware: "9.12.0" }));
          return;
        }

        if (url === "/api/v0/cores/self/config/id_mode") {
          if (req.method === "PUT") idMode = Boolean(body?.mode);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ mode: idMode }));
          return;
        }

        if (url === "/api/v0/cores/self/config/network" && req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              hostname: "Core-110f-Lab",
              interfaces: [{ name: "LAN A", mode: "static", address: "192.168.1.50" }],
            })
          );
          return;
        }

        // Link media to playlist: POST /api/v0/cores/self/media_playlists/{id}/media
        const linkMatch = url.match(/^\/api\/v0\/cores\/self\/media_playlists\/([^/]+)\/media$/);
        if (linkMatch && req.method === "POST") {
          const pl = playlists.find((p) => p.id === linkMatch[1]);
          if (!pl) {
            res.writeHead(404);
            res.end("Not Found");
            return;
          }
          const items = Array.isArray(body) ? body : [body];
          pl.media.push(...items);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(pl));
          return;
        }

        if (url.startsWith("/api/v0/cores/self/media_playlists")) {
          if (req.method === "GET" && url === "/api/v0/cores/self/media_playlists") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(playlists));
            return;
          }
          const idMatch = url.match(/^\/api\/v0\/cores\/self\/media_playlists\/([^/]+)$/);
          if (req.method === "GET" && idMatch) {
            const pl = playlists.find((p) => p.id === idMatch[1]);
            res.writeHead(pl ? 200 : 404, { "Content-Type": "application/json" });
            res.end(JSON.stringify(pl ?? { error: "Not Found" }));
            return;
          }
          if (req.method === "POST") {
            lastCreatePlaylistBody = body;
            // Per Q-SYS spec, POST /media_playlists only accepts { name } and ignores media
            const created = { id: "pl-2", name: body.name, media: [] };
            playlists.push(created);
            res.writeHead(201, { "Content-Type": "application/json" });
            res.end(JSON.stringify(created));
            return;
          }
          if (req.method === "DELETE") {
            const id = url.split("/").pop();
            playlists = playlists.filter((p) => p.id !== id);
            res.writeHead(204);
            res.end();
            return;
          }
        }

        if (url.startsWith("/api/v0/cores/self/media")) {
          if (req.method === "GET") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify([{ name: "Audio", type: "folder" }]));
            return;
          }
          if (req.method === "POST") {
            res.writeHead(201, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ name: body.name, type: "folder" }));
            return;
          }
        }

        res.writeHead(404);
        res.end("Not Found");
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        port = typeof addr === "object" && addr ? addr.port : 0;
        resolve();
      });
    });
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("authenticates, toggles ID mode, reads network config, and links playlist media per spec", async () => {
    const api = new CoreManagerApiClient({
      host: "127.0.0.1",
      port,
      scheme: "http",
      username: "admin",
      password: "secret",
      allowInsecureHttpAuth: true,
    });

    const info = await api.getCoreInfo();
    expect(info.name).toBe("Core-110f-Lab");

    const idRes = await api.setIdMode(true);
    expect(idRes.mode).toBe(true);

    const net = await api.getNetworkConfig();
    expect(net.hostname).toBe("Core-110f-Lab");

    // Verify createPlaylist sends ONLY { name } and then links media via POST .../media
    const created = (await api.createPlaylist("Chimes", ["Audio/chime.wav"])) as {
      id: string;
      name: string;
      media: Array<{ path: string }>;
    };
    expect(lastCreatePlaylistBody).toEqual({ name: "Chimes" });
    expect(created.name).toBe("Chimes");
    expect(created.media).toEqual([{ path: "Audio/chime.wav" }]);

    const list = (await api.listPlaylists()) as Array<{ id: string }>;
    expect(list.length).toBe(2);

    await api.deletePlaylist("pl-2");
    await api.logout();
    api.destroy();
  });

  it("automatically re-authenticates when a bearer token expires (HTTP 401)", async () => {
    const api = new CoreManagerApiClient({
      host: "127.0.0.1",
      port,
      scheme: "http",
      username: "admin",
      password: "secret",
      allowInsecureHttpAuth: true,
    });

    await api.getCoreInfo();
    activeToken = "tok-refreshed";
    const info2 = await api.getCoreInfo();
    expect(info2.model).toBe("Core 110f");
    api.destroy();
  });

  it("handles mid-stream socket resets cleanly without crashing the process", async () => {
    const api = new CoreManagerApiClient({
      host: "127.0.0.1",
      port,
      scheme: "http",
      username: "admin",
      password: "secret",
      allowInsecureHttpAuth: true,
    });

    await expect(api.request("GET", "/api/v0/reset-mid-stream")).rejects.toThrow(
      /aborted|prematurely|stream error|request failed/i
    );
    api.destroy();
  });

  it("rejects path traversal in encodeMediaPath and cleartext HTTP passwords by default", () => {
    expect(
      () =>
        new CoreManagerApiClient({
          host: "127.0.0.1",
          port,
          scheme: "http",
          username: "admin",
          password: "secret",
        })
    ).toThrow(/cleartext HTTP/i);

    const api = new CoreManagerApiClient({ host: "127.0.0.1", port, scheme: "http" });
    expect(() => api.encodeMediaPath("../media_playlists/pl-1")).toThrow(/path traversal/i);
    expect(() => api.encodeMediaPath("Audio/./secret")).toThrow(/path traversal/i);
    expect(() => api.encodeMediaPath("Audio//double")).toThrow(/path traversal/i);
    expect(api.encodeMediaPath("Audio/My Song.wav")).toBe(
      "/api/v0/cores/self/media/Audio/My%20Song.wav"
    );
    api.destroy();
  });

  it("blocks readOnly bypass when host override matches a readOnly registered Core", async () => {
    const manager = new CoreManager();
    await manager.registerCore({
      id: "ro-core",
      host: "192.168.1.50",
      autoConnect: false,
      readOnly: true,
    });

    const cache = new Map<string, CoreManagerApiClient>();
    expect(() =>
      resolveApiClient(manager, cache, { host: "192.168.1.50" }, true)
    ).toThrow(/read-only mode/i);

    // Unknown unmanaged host also refused for writes by default
    expect(() =>
      resolveApiClient(manager, cache, { host: "192.168.1.99" }, true)
    ).toThrow(/unmanaged host/i);

    // Reads on readOnly Core still succeed
    const ctx = resolveApiClient(manager, cache, { host: "192.168.1.50" }, false);
    expect(ctx.auditCoreId).toBe("ro-core");
    ctx.api.destroy();
  });

  it("refuses root deletion in deleteMedia and validates folderName backslashes/null bytes", async () => {
    const api = new CoreManagerApiClient({ host: "127.0.0.1", port, scheme: "http" });
    await expect(api.deleteMedia("")).rejects.toThrow(/root \/media/i);
    await expect(api.deleteMedia("/")).rejects.toThrow(/root \/media/i);
    await expect(api.deleteMedia("///")).rejects.toThrow(/root \/media/i);
    await expect(api.createMediaFolder("/", "bad\\dir")).rejects.toThrow(/Invalid folderName/i);
    await expect(api.createMediaFolder("/", "bad\0dir")).rejects.toThrow(/Invalid folderName/i);
    api.destroy();
  });

  it("keys clientCache by password hash and enforces readOnly across multiple Cores sharing a host", async () => {
    const manager = new CoreManager();
    await manager.registerCore({
      id: "rw-tunnel",
      host: "192.168.1.50",
      port: 1710,
      autoConnect: false,
      readOnly: false,
    });
    await manager.registerCore({
      id: "ro-tunnel",
      host: "192.168.1.50",
      port: 1711,
      autoConnect: false,
      readOnly: true,
    });

    const cache = new Map<string, CoreManagerApiClient>();
    expect(() =>
      resolveApiClient(manager, cache, { host: "192.168.1.50" }, true)
    ).toThrow(/read-only mode/i);

    const ctx1 = resolveApiClient(
      manager,
      cache,
      { host: "127.0.0.1", port, scheme: "https", username: "admin", password: "wrong" },
      false
    );
    const ctx2 = resolveApiClient(
      manager,
      cache,
      { host: "127.0.0.1", port, scheme: "https", username: "admin", password: "secret" },
      false
    );
    expect(ctx1.api).not.toBe(ctx2.api);
    ctx1.api.destroy();
    ctx2.api.destroy();
  });

  it("requires name or mediaPaths for qsys_manage_playlists update action", async () => {
    const manager = new CoreManager();
    await manager.registerCore({
      id: "lab-core",
      host: "127.0.0.1",
      autoConnect: false,
      readOnly: false,
    });

    const mcpServer = createQsysMcpServer(manager);
    const mcpClient = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

    try {
      const res = await mcpClient.callTool({
        name: "qsys_manage_playlists",
        arguments: {
          coreId: "lab-core",
          port,
          scheme: "http",
          action: "update",
          playlistId: "pl-1",
        },
      });
      expect(res.isError).toBe(true);
      const text = (res.content as Array<{ text?: string }>)[0]?.text ?? "";
      expect(text).toMatch(/At least one of `name` or `mediaPaths` is required/i);
    } finally {
      await mcpClient.close();
      await mcpServer.close();
    }
  });
});

describe("QDP Discovery Protocol Parser, UDP Scanner & Reconciler", () => {
  it("parses QDP XML packets, prefers top-level <name> over nested <name>, and guards empty types", () => {
    const xmlNested = `<QDP><interface><name>eth0</name></interface><name>NV32H-Table</name><type>NV-32-H</type><lan_a_ip>192.168.1.77</lan_a_ip><version>9.12.0</version></QDP>`;
    const xmlCore = `<QDP><name>Core-110f-Main</name><type>Core 110f</type><lan_a_ip>192.168.1.50</lan_a_ip><design_name>Boardroom</design_name></QDP>`;
    const xmlEmptyType = `<QDP><name>Mystery-Box</name><type>-</type><lan_a_ip>192.168.1.99</lan_a_ip></QDP>`;

    const d1 = parseQdpPacket(xmlNested, { address: "192.168.1.77", port: 2467 });
    const d2 = parseQdpPacket(xmlCore, { address: "192.168.1.50", port: 2467 });
    const d3 = parseQdpPacket(xmlEmptyType, { address: "192.168.1.99", port: 2467 });

    expect(d1?.name).toBe("NV32H-Table");
    expect(d1?.isCore).toBe(false);
    expect(d2?.isCore).toBe(true);
    expect(d2?.designName).toBe("Boardroom");

    const recon = reconcileQdpWithMissingComponents(
      [
        { name: "NV32H_Table", type: "nv_32_h" },
        { name: "Amp_Patio", type: "amplifier_cxq" },
      ],
      [d1!, d2!, d3!]
    );

    expect(recon[0]?.matchType).toBe("likely_typo_or_case");
    expect(recon[0]?.matchedDevice?.name).toBe("NV32H-Table");
    // Must NOT falsely match Mystery-Box with type "-"
    expect(recon[1]?.matchType).toBe("not_seen_on_qdp");
  });

  it("handles repeated sibling tags around nested blocks without losing top-level fields", () => {
    const xmlSiblingWrap = `<QDP><ip>192.168.1.50</ip><interface><name>eth0</name></interface><name>Core-110f</name><type>Core 110f</type><ip>10.0.0.50</ip></QDP>`;
    const parsed = parseQdpPacket(xmlSiblingWrap, { address: "192.168.1.50", port: 2467 });
    expect(parsed?.name).toBe("Core-110f");
    expect(parsed?.lanAIp).toBe("192.168.1.50");
    expect(parsed?.isCore).toBe(true);
  });

  it("receives and deduplicates live UDP QDP packets", async () => {
    const probe = dgram.createSocket("udp4");
    const testPort = await new Promise<number>((resolve) => {
      probe.bind(0, "127.0.0.1", () => {
        const p = probe.address().port;
        probe.close(() => resolve(p));
      });
    });

    const scanPromise = scanQdpDevices({
      port: testPort,
      durationMs: 250,
      joinMulticast: false,
    });

    await new Promise((r) => setTimeout(r, 40));
    const sender = dgram.createSocket("udp4");
    const packet = Buffer.from(
      `<QDP><name>Core-Nano-1</name><type>Core Nano</type><lan_a_ip>127.0.0.1</lan_a_ip><version>9.12.0</version></QDP>`
    );
    sender.send(packet, testPort, "127.0.0.1");
    sender.send(packet, testPort, "127.0.0.1");

    const found = await scanPromise;
    sender.close();

    expect(found.length).toBe(1);
    expect(found[0]?.name).toBe("Core-Nano-1");
    expect(found[0]?.isCore).toBe(true);
    expect(found[0]?.packetCount).toBe(2);
  });
});
