import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PersistentAuditLog, REDACTED, redact } from "../src/audit/auditLog.js";
import { runSelfHeal } from "../src/diagnostics/selfHeal.js";
import { MockQsysCore } from "../src/mock/mockCore.js";
import { CoreManager } from "../src/qrc/manager.js";
import { QsysStatusCode, type WriteAuditEntry } from "../src/qrc/types.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "qsys-audit-"));
  tempDirs.push(dir);
  return dir;
}

function sampleEntry(n: number): WriteAuditEntry {
  return {
    id: `audit-${String(n).padStart(4, "0")}`,
    timestamp: `2026-12-20T00:00:${String(n).padStart(2, "0")}Z`,
    caller: "agent-helpdesk",
    coreId: "chapel-core",
    action: "set_component",
    target: "Main_Gain",
    control: "Main_Gain",
    previousValue: { Name: "Main_Gain", Controls: [{ Name: "gain", Value: -12 }] },
    oldValue: { Name: "Main_Gain", Controls: [{ Name: "gain", Value: -12 }] },
    newValue: [{ Name: "gain", Value: -6 }],
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("PersistentAuditLog", () => {
  it("appends JSONL, creates parent directories, and sets owner-only file mode", () => {
    const auditPath = join(makeTempDir(), "nested", "audit.jsonl");
    const log = new PersistentAuditLog({ path: auditPath });

    log.append(sampleEntry(1));
    log.append(sampleEntry(2));

    const lines = readFileSync(auditPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      id: "audit-0001",
      caller: "agent-helpdesk",
      coreId: "chapel-core",
      control: "Main_Gain",
    });

    if (process.platform !== "win32") {
      expect(statSync(auditPath).mode & 0o777).toBe(0o600);
    }
  });

  it("rotates by size, enforces retention count, and reads newest entries across files", () => {
    const dir = makeTempDir();
    const auditPath = join(dir, "audit.jsonl");
    const log = new PersistentAuditLog({ path: auditPath, maxBytes: 750, keep: 2 });

    for (let i = 1; i <= 12; i++) {
      log.append(sampleEntry(i));
    }

    expect(readdirSync(dir).sort()).toEqual(["audit.jsonl", "audit.jsonl.1", "audit.jsonl.2"]);

    const recent = log.readRecent(4);
    expect(recent.map((e) => e.id)).toEqual([
      "audit-0009",
      "audit-0010",
      "audit-0011",
      "audit-0012",
    ]);
  });

  it("skips malformed lines and repairs an unterminated trailing partial line on startup", () => {
    const auditPath = join(makeTempDir(), "audit.jsonl");
    const first = new PersistentAuditLog({ path: auditPath });
    first.append(sampleEntry(1));
    // Simulate a crash mid-write leaving a partial line with no trailing newline
    appendFileSync(auditPath, '{"id":"audit-0002","truncated":', "utf8");

    // Reopening appends a newline before the next record so entry 3 is not glued to the partial line
    const reopened = new PersistentAuditLog({ path: auditPath });
    reopened.append(sampleEntry(3));

    const recent = reopened.readRecent(10);
    expect(recent.map((e) => e.id)).toEqual(["audit-0001", "audit-0003"]);
  });

  it("falls back to in-memory audit log when auditLogFallbackToMemory is true and path is unwritable, but throws when strict", () => {
    // Use a regular file as the parent directory so mkdirSync deterministically fails (ENOTDIR/EEXIST)
    const blocker = join(makeTempDir(), "not-a-dir");
    writeFileSync(blocker, "file", "utf8");
    const unwritablePath = join(blocker, "audit.jsonl");

    const warnSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const fallbackManager = new CoreManager({
        auditLogPath: unwritablePath,
        auditLogFallbackToMemory: true,
      });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).toMatch(/falling back to in-memory audit log/i);

      fallbackManager.recordAudit({
        coreId: "c1",
        action: "set_control",
        target: "MainMute",
        previousValue: { Value: 0 },
        newValue: 1,
      });
      expect(fallbackManager.getAuditLog("c1")).toHaveLength(1);
    } finally {
      warnSpy.mockRestore();
    }

    // When explicit persistence is requested (fallback disabled), constructor throws
    expect(() => new CoreManager({ auditLogPath: unwritablePath })).toThrow();
  });

  it("redacts secret-looking fields at any depth before persisting", () => {
    const auditPath = join(makeTempDir(), "audit.jsonl");
    const log = new PersistentAuditLog({ path: auditPath });

    log.append({
      ...sampleEntry(1),
      newValue: {
        headers: { Authorization: "Bearer super-secret", "x-api-key": "key-123" },
        nested: [{ password: "pw", safe: "ok" }],
      },
    });

    const raw = readFileSync(auditPath, "utf8");
    expect(raw).not.toContain("super-secret");
    expect(raw).not.toContain("key-123");
    expect(raw).not.toContain('"pw"');
    expect(raw).toContain("ok");
    expect(redact({ token: "abc", value: 42 })).toEqual({ token: REDACTED, value: 42 });
  });
});

describe("CoreManager persistent audit & cross-restart rollback (ROADMAP 5.1)", () => {
  it("reloads audit log on restart, rolls back a pre-restart batchId, and does not double-rollback", async () => {
    const auditPath = join(makeTempDir(), "audit.jsonl");
    const mockCore = new MockQsysCore({ injectInitialIssues: true });
    mockCore.addComponent("Mic_Preamp", "mic_preamp", [
      { Name: "status", Type: "Status", Value: QsysStatusCode.OK, String: "OK" },
      { Name: "gain", Type: "Float", Value: 15, String: "15.0dB", ValueMin: -60, ValueMax: 30 },
      { Name: "clip", Type: "Boolean", Value: 1, String: "true" },
      { Name: "rms.meter", Type: "Float", Value: -12, String: "-12.0dB" },
    ]);
    await mockCore.start(0);

    try {
      // 1. First CoreManager instance performs a live self-heal batch
      const manager1 = new CoreManager({
        auditLogPath: auditPath,
        defaultCaller: "agent-helpdesk",
      });
      await manager1.connect({ id: "heal-core", host: "127.0.0.1", port: mockCore.port });

      const live = await runSelfHeal(manager1, {
        coreId: "heal-core",
        dryRun: false,
        clipAttenuationDb: 6,
        verifyDelayMs: 15,
      });
      expect(live.batchId).toBeTruthy();
      expect(live.executedActions.length).toBeGreaterThanOrEqual(2);

      // Verify joinable gateway fields were persisted
      const beforeRestart = manager1.getAuditLog("heal-core");
      expect(beforeRestart.length).toBeGreaterThanOrEqual(2);
      expect(beforeRestart[0]).toMatchObject({
        caller: "agent-helpdesk",
        coreId: "heal-core",
        control: beforeRestart[0]!.target,
      });
      expect(beforeRestart[0]!.oldValue).toBeDefined();

      // Simulate process shutdown
      await manager1.disconnect();

      // 2. Fresh CoreManager instance starts up pointing at the same JSONL file
      const manager2 = new CoreManager({
        auditLogPath: auditPath,
        defaultCaller: "agent-helpdesk",
      });
      await manager2.connect({ id: "heal-core", host: "127.0.0.1", port: mockCore.port });

      // Audit ID sequence continues past reloaded entries (no ID collisions)
      const reloadedCount = manager2.getAuditLog("heal-core").length;
      expect(reloadedCount).toBe(beforeRestart.length);

      // Roll back the pre-restart batchId
      const rb = await manager2.rollback({ coreId: "heal-core", batchId: live.batchId });
      expect(rb.rolledBack.length).toBeGreaterThanOrEqual(2);

      // Verify hardware state on mock Core was restored to pre-heal values
      const { client } = manager2.resolveCore("heal-core");
      const amp = await client.getComponentValues("Amp_CXQ_4K4", ["standby"]);
      expect(amp.Controls[0]?.Value).toBe(1);
      const mic = await client.getComponentValues("Mic_Preamp", ["gain"]);
      expect(mic.Controls[0]?.Value).toBe(15);

      await manager2.disconnect();

      // 3. Third CoreManager instance restarts after rollback: already-reverted batch must not re-apply
      const manager3 = new CoreManager({ auditLogPath: auditPath });
      await manager3.connect({ id: "heal-core", host: "127.0.0.1", port: mockCore.port });
      const secondRb = await manager3.rollback({ coreId: "heal-core", batchId: live.batchId });
      expect(secondRb.rolledBack).toEqual([]);
      expect(secondRb.skipped).toEqual([]);
      await manager3.disconnect();
    } finally {
      await mockCore.stop();
    }
  });
});
