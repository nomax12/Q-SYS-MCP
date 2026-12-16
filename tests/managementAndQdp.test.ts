import http from "node:http";
import dgram from "node:dgram";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { CoreManagerApiClient } from "../src/management/coreManagerApi.js";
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

  beforeEach(async () => {
    activeToken = "tok-initial";
    idMode = false;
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

        if (url.startsWith("/api/v0/cores/self/media_playlists")) {
          if (req.method === "GET" && url === "/api/v0/cores/self/media_playlists") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(playlists));
            return;
          }
          if (req.method === "POST") {
            const created = { id: "pl-2", name: body.name, media: body.media ?? [] };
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

  it("authenticates, toggles ID mode, reads network config, and manages playlists", async () => {
    const api = new CoreManagerApiClient({
      host: "127.0.0.1",
      port,
      scheme: "http",
      username: "admin",
      password: "secret",
    });

    const info = await api.getCoreInfo();
    expect(info.name).toBe("Core-110f-Lab");

    const idRes = await api.setIdMode(true);
    expect(idRes.mode).toBe(true);

    const net = await api.getNetworkConfig();
    expect(net.hostname).toBe("Core-110f-Lab");

    const created = (await api.createPlaylist("Chimes", ["Audio/chime.wav"])) as { id: string; name: string };
    expect(created.name).toBe("Chimes");

    const list = (await api.listPlaylists()) as Array<{ id: string }>;
    expect(list.length).toBe(2);

    await api.deletePlaylist("pl-2");
    await api.logout();
  });

  it("automatically re-authenticates when a bearer token expires (HTTP 401)", async () => {
    const api = new CoreManagerApiClient({
      host: "127.0.0.1",
      port,
      scheme: "http",
      username: "admin",
      password: "secret",
    });

    await api.getCoreInfo();
    // Simulate token expiry on Core
    activeToken = "tok-refreshed";
    const info2 = await api.getCoreInfo();
    expect(info2.model).toBe("Core 110f");
  });
});

describe("QDP Discovery Protocol Parser, UDP Scanner & Reconciler", () => {
  it("parses QDP XML packets and reconciles missing components", () => {
    const xml1 = `<QDP><name>NV32H-Table</name><type>NV-32-H</type><lan_a_ip>192.168.1.77</lan_a_ip><version>9.12.0</version></QDP>`;
    const xml2 = `<QDP><name>Core-110f-Main</name><type>Core 110f</type><lan_a_ip>192.168.1.50</lan_a_ip><design_name>Boardroom</design_name></QDP>`;

    const d1 = parseQdpPacket(xml1, { address: "192.168.1.77", port: 2467 });
    const d2 = parseQdpPacket(xml2, { address: "192.168.1.50", port: 2467 });

    expect(d1?.name).toBe("NV32H-Table");
    expect(d1?.isCore).toBe(false);
    expect(d2?.isCore).toBe(true);
    expect(d2?.designName).toBe("Boardroom");

    const recon = reconcileQdpWithMissingComponents(
      [
        { name: "NV32H_Table", type: "nv_32_h" },
        { name: "Amp_Patio", type: "amplifier_cxq" },
      ],
      [d1!, d2!]
    );

    expect(recon[0]?.matchType).toBe("likely_typo_or_case");
    expect(recon[0]?.matchedDevice?.name).toBe("NV32H-Table");
    expect(recon[1]?.matchType).toBe("not_seen_on_qdp");
  });

  it("receives and deduplicates live UDP QDP packets", async () => {
    // Pick a free ephemeral UDP port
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

    // Give scanner a moment to bind, then send two QDP beacons from the same device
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
