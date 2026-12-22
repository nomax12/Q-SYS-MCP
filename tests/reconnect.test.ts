import net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockQsysCore } from "../src/mock/mockCore.js";
import { QrcClient } from "../src/qrc/client.js";
import { CoreManager } from "../src/qrc/manager.js";

const FAST = { reconnectMinMs: 20, reconnectMaxMs: 60 };
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("automatic reconnect", () => {
  let mock: MockQsysCore;
  let port: number;
  let manager: CoreManager;

  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mock = new MockQsysCore({ port: 0 });
    port = await mock.start();
    manager = new CoreManager(FAST);
  });
  afterEach(async () => {
    await manager.disconnect();
    await mock.stop();
    vi.restoreAllMocks();
    for (const name of ["QSYS_HOST", "QSYS_PORT"]) delete process.env[name];
  });
  const core = () => manager.listCores()[0]!;
  const connected = () => vi.waitFor(() => expect(core()).toMatchObject({ connected: true, reconnecting: false }), { timeout: 3000 });
  const reboot = async (downMs: number, options = {}) => {
    await mock.stop();
    await vi.waitFor(() => expect(core()).toMatchObject({ connected: false, reconnecting: true }));
    await wait(downMs);
    mock = new MockQsysCore(options);
    await mock.start(port);
  };

  it("comes back after a Core reboots, every time", async () => {
    await manager.connect({ id: "a", host: "127.0.0.1", port });
    for (let i = 0; i < 2; i++) {
      await reboot(150);
      await connected();
      await expect(manager.resolveCore("a").client.getStatus()).resolves.toMatchObject({ State: "Active" });
    }
  });

  it("finds a configured Core that was offline at startup", async () => {
    await mock.stop();
    process.env.QSYS_HOST = "127.0.0.1";
    process.env.QSYS_PORT = String(port);
    expect(await manager.loadFromEnvironment()).toHaveLength(1);
    expect(core()).toMatchObject({ connected: false, reconnecting: true });
    mock = new MockQsysCore({ port });
    await mock.start(port);
    await connected();
  });

  it("stays away after a deliberate disconnect, and doesn't retry a failed qsys_connect", async () => {
    await manager.connect({ id: "a", host: "127.0.0.1", port });
    const { client } = manager.resolveCore("a");
    const connect = vi.spyOn(client, "connect");
    await manager.disconnect("a");
    await mock.stop();
    await expect(manager.connect({ id: "typo", host: "127.0.0.1", port })).rejects.toThrow();
    expect(core()).toMatchObject({ id: "typo", reconnecting: false });
    await wait(120);
    expect(connect).not.toHaveBeenCalled();
    expect(client.isConnected).toBe(false);
  });

  it("logs on again, and never counts a refused logon as connected", async () => {
    await mock.stop();
    mock = new MockQsysCore({ port, username: "av", password: "right" });
    await mock.start(port);
    await expect(manager.connect({ id: "bad", host: "127.0.0.1", port, username: "av", password: "wrong" })).rejects.toThrow(/Logon failed/);
    expect(core().connected).toBe(false);
    await manager.disconnect();

    await manager.connect({ id: "a", host: "127.0.0.1", port, username: "av", password: "right" });
    await reboot(0, { username: "av", password: "right" });
    await connected();
    await expect(manager.resolveCore("a").client.getStatus()).resolves.toBeDefined();
  });

  it("notices a Core that goes silent without closing the connection", async () => {
    // Answers the first status request, then nothing, like a Core that lost power.
    let answered = 0;
    const silent = net.createServer((socket) => {
      socket.on("error", () => {});
      socket.on("data", () => {
        if (answered++ === 0) socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { State: "Active" } })}\0`);
      });
    });
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const client = new QrcClient({ host: "127.0.0.1", port: (silent.address() as net.AddressInfo).port, keepAliveIntervalMs: 40, requestTimeoutMs: 60 });
    const closed = new Promise<void>((resolve) => client.once("close", resolve));
    await client.connect();
    await closed;
    expect(client.isConnected).toBe(false);
    await new Promise((resolve) => silent.close(resolve));
  });

  describe("while a Core is still starting", () => {
    // Accepts the connection, and answers only when told to.
    let sockets: net.Socket[];
    let received: { id: number; method: string }[];
    let server: net.Server;
    let client: QrcClient;
    const answer = (socket: net.Socket, id: number, result: unknown = { State: "Active" }) =>
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\0`);

    beforeEach(async () => {
      sockets = [];
      received = [];
      server = net.createServer((socket) => {
        sockets.push(socket);
        socket.on("error", () => {});
        socket.on("data", (d) => received.push(...d.toString().split("\0").filter(Boolean).map((f) => JSON.parse(f))));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      client = new QrcClient({ host: "127.0.0.1", port: (server.address() as net.AddressInfo).port, username: "av", password: "pw" });
    });
    afterEach(async () => {
      await client.disconnect();
      sockets.forEach((s) => s.destroy());
      await new Promise((resolve) => server.close(resolve));
    });
    const methods = () => received.map((r) => r.method);

    it("isn't connected, and sends nothing for callers, until logon and status are done", async () => {
      const connecting = Promise.all([client.connect(), client.connect()]);
      await vi.waitFor(() => expect(methods()).toEqual(["Logon"]));
      expect(client.isConnected).toBe(false);
      await expect(client.setNamedControl("Mute", 1)).rejects.toThrow(/Not connected/);
      answer(sockets[0]!, received[0]!.id, true);
      await vi.waitFor(() => expect(methods()).toEqual(["Logon", "StatusGet"]));
      expect(client.isConnected).toBe(false);
      answer(sockets[0]!, received[1]!.id);
      await connecting;
      expect(client.isConnected).toBe(true);
      // Two callers, one connection.
      expect(sockets).toHaveLength(1);
      expect(methods()).toEqual(["Logon", "StatusGet"]);
    });

    it("a disconnect part way through ends the attempt", async () => {
      const connecting = client.connect();
      const failed = expect(connecting).rejects.toThrow(/disconnected/);
      await vi.waitFor(() => expect(methods()).toEqual(["Logon"]));
      await client.disconnect();
      await failed;
      expect(client.isConnected).toBe(false);

      const early = client.connect();
      const earlyFailed = expect(early).rejects.toThrow(/closed before it was ready/);
      await client.disconnect();
      await earlyFailed;
      expect(client.isConnected).toBe(false);
    });

    it("ignores late data from a socket it has let go of", async () => {
      const notified = vi.fn();
      client.on("notification", notified);
      const connecting = client.connect();
      await vi.waitFor(() => expect(received).toHaveLength(1));
      answer(sockets[0]!, received[0]!.id, true);
      await vi.waitFor(() => expect(received).toHaveLength(2));
      answer(sockets[0]!, received[1]!.id);
      await connecting;
      const old = (client as unknown as { socket: net.Socket }).socket;
      const gone = client.disconnect();
      old.emit("data", Buffer.from('{"jsonrpc":"2.0","method":"EngineStatus","params":{"State":"Fault"}}\0{"half'));
      await gone;
      expect(notified).not.toHaveBeenCalled();
      expect(client.lastEngineStatus).toMatchObject({ State: "Active" });
    });
  });
});
