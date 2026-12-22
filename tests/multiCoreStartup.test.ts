import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MockQsysCore } from "../src/mock/mockCore.js";
import { CoreManager } from "../src/qrc/manager.js";

const ENV = ["QSYS_CORES_CONFIG", "QSYS_HOST", "QSYS_PORT", "QSYS_CORE_ID", "QSYS_AUDIT_LOG_PATH"];

describe("startup with several Cores", () => {
  let mock: MockQsysCore;
  let manager: CoreManager;
  let dir: string;
  let deadPort: number;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(async () => {
    savedEnv = Object.fromEntries(ENV.map((name) => [name, process.env[name]]));
    for (const name of ENV) delete process.env[name];
    dir = mkdtempSync(join(tmpdir(), "qsys-startup-"));
    mock = new MockQsysCore({ port: 0 });
    await mock.start();
    manager = new CoreManager();
    // A port that was just free, so connecting to it is refused.
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    deadPort = (probe.address() as net.AddressInfo).port;
    await new Promise((resolve) => probe.close(resolve));
  });

  afterEach(async () => {
    await manager.disconnect();
    await mock.stop();
    rmSync(dir, { recursive: true, force: true });
    for (const name of ENV) {
      if (savedEnv[name] === undefined) delete process.env[name];
      else process.env[name] = savedEnv[name];
    }
  });

  const configure = (cores: object[]) => {
    const path = join(dir, "cores.json");
    writeFileSync(path, JSON.stringify({ cores }));
    process.env.QSYS_CORES_CONFIG = path;
  };
  const connected = () => manager.listCores().map((c) => [c.id, c.connected]);

  it("connects the Cores listed after one that is offline, and names the one that failed", async () => {
    configure([
      { id: "offline", host: "127.0.0.1", port: deadPort },
      { id: "chapel", host: "127.0.0.1", port: mock.port },
      { id: "manual", host: "127.0.0.1", port: mock.port, autoConnect: false },
    ]);

    const failures = await manager.loadFromEnvironment();

    expect(failures).toEqual([{ coreId: "offline", error: expect.stringContaining(String(deadPort)) }]);
    expect(connected()).toEqual([["offline", false], ["chapel", true], ["manual", false]]);
    await expect(manager.resolveCore("chapel").client.getStatus()).resolves.toMatchObject({ State: "Active" });
    await expect(manager.resolveCore("offline").client.getStatus()).rejects.toThrow(/Not connected/);
  });

  it("uses the last entry when an ID is listed twice", async () => {
    configure([
      { id: "chapel", host: "127.0.0.1", port: deadPort },
      { id: "chapel", host: "127.0.0.1", port: mock.port },
    ]);
    expect(await manager.loadFromEnvironment()).toEqual([]);
    expect(connected()).toEqual([["chapel", true]]);
  });

  it("reports an offline Core set through QSYS_HOST", async () => {
    process.env.QSYS_HOST = "127.0.0.1";
    process.env.QSYS_PORT = String(deadPort);
    expect(await manager.loadFromEnvironment()).toMatchObject([{ coreId: "default" }]);
    expect(connected()).toEqual([["default", false]]);
  });
});
