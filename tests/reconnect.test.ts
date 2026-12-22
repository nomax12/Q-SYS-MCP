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
});
