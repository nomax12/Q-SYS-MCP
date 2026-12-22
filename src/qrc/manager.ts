import fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PersistentAuditLog, type AuditLogOptions } from "../audit/auditLog.js";
import { QrcClient } from "./client.js";
import type { CoreConfig, QrcEngineStatus, WriteAuditEntry } from "./types.js";

export interface ManagedCore {
  config: CoreConfig;
  client: QrcClient;
}

export interface CoreManagerOptions {
  /** Optional path to a JSONL file for persisting write audit entries across restarts. */
  auditLogPath?: string;
  /**
   * When true, if opening/creating `auditLogPath` fails (for example in a read-only
   * environment when using the default path), log a warning to stderr and continue
   * with an in-memory audit log instead of throwing. Default false.
   */
  auditLogFallbackToMemory?: boolean;
  /** Maximum bytes per audit log file before rotating (default 10 MiB). */
  auditMaxBytes?: number;
  /** Number of rotated audit log files to retain (default 5). */
  auditKeepFiles?: number;
  /** Maximum number of recent audit entries kept in memory (default 200). */
  maxAuditEntries?: number;
  /** Optional default caller identifier recorded on audit entries. */
  defaultCaller?: string;
  /** Delay before the first reconnect attempt (default 2 s). It doubles after each failure. */
  reconnectMinMs?: number;
  /** Longest delay between reconnect attempts (default 60 s). */
  reconnectMaxMs?: number;
}

/** Per-user default audit log path that does not depend on the current working directory. */
export function defaultAuditLogPath(): string {
  return join(homedir(), ".q-sys-mcp", "audit.jsonl");
}

export type CoreRegisteredListener = (
  coreId: string,
  client: QrcClient,
  config: CoreConfig
) => void;

const AUDIT_ID_RE = /^audit-(\d+)$/;

/**
 * Manages multiple named Q-SYS Core QRC connections, safety guardrails, and write audit logs.
 */
export class CoreManager {
  private cores = new Map<string, ManagedCore>();
  private auditLog: WriteAuditEntry[] = [];
  private readonly maxAuditEntries: number;
  private readonly defaultCaller?: string;
  private persistentAudit?: PersistentAuditLog;
  private registerListeners = new Set<CoreRegisteredListener>();
  /** Connections to bring back when they drop, with the state of the current outage. */
  private readonly supervised = new Map<QrcClient, { delayMs: number; busy: boolean; timer?: NodeJS.Timeout }>();
  private readonly reconnectMinMs: number;
  private readonly reconnectMaxMs: number;

  constructor(options?: CoreManagerOptions) {
    this.maxAuditEntries = Math.max(1, options?.maxAuditEntries ?? 200);
    this.defaultCaller = options?.defaultCaller;
    this.reconnectMinMs = options?.reconnectMinMs ?? 2_000;
    this.reconnectMaxMs = options?.reconnectMaxMs ?? 60_000;
    if (options?.auditLogPath) {
      try {
        this.configureAuditLog({
          path: options.auditLogPath,
          maxBytes: options.auditMaxBytes,
          keep: options.auditKeepFiles,
        });
      } catch (err) {
        if (options.auditLogFallbackToMemory) {
          this.persistentAudit = undefined;
          console.error(
            `[q-sys-mcp] Warning: could not initialize persistent audit log at ${options.auditLogPath} (${(err as Error).message}); falling back to in-memory audit log.`
          );
        } else {
          throw err;
        }
      }
    }
  }

  /**
   * Attach a persistent JSONL audit log and reload the newest entries from disk
   * so `getAuditLog` and `rollback` survive process restarts.
   */
  configureAuditLog(options: AuditLogOptions): void {
    this.persistentAudit = new PersistentAuditLog(options);
    const loaded = this.persistentAudit.readRecent(this.maxAuditEntries);

    const rolledBackIds = new Set<string>();
    let maxSeq = 0;
    for (const entry of loaded) {
      if (entry.action === "rollback" && entry.rolledBackAuditId) {
        rolledBackIds.add(entry.rolledBackAuditId);
      }
      const match = AUDIT_ID_RE.exec(entry.id);
      if (match) {
        const seq = Number(match[1]);
        if (seq > maxSeq) maxSeq = seq;
      }
    }

    for (const entry of loaded) {
      if (rolledBackIds.has(entry.id)) {
        entry.rolledBack = true;
      }
    }

    this.auditLog = loaded.slice(-this.maxAuditEntries);
    if (maxSeq >= this.auditSeq) {
      this.auditSeq = maxSeq + 1;
    }
  }

  onCoreRegistered(listener: CoreRegisteredListener): () => void {
    this.registerListeners.add(listener);
    for (const { config, client } of this.cores.values()) {
      listener(config.id, client, config);
    }
    return () => {
      this.registerListeners.delete(listener);
    };
  }

  /**
   * Registers every configured Core and connects to them all at once, so a Core that is
   * offline neither hides nor delays the others. Returns the Cores that failed to connect;
   * they stay registered and are retried in the background.
   */
  async loadFromEnvironment(): Promise<Array<{ coreId: string; error: string }>> {
    if (!this.persistentAudit && process.env.QSYS_AUDIT_LOG_PATH) {
      this.configureAuditLog({ path: process.env.QSYS_AUDIT_LOG_PATH });
    }

    const configPath = process.env.QSYS_CORES_CONFIG;
    if (configPath && fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, "utf8");
      const parsed = JSON.parse(raw) as { cores?: CoreConfig[] };
      return this.registerAll(parsed.cores ?? []);
    }

    const host = process.env.QSYS_HOST;
    if (host) {
      return this.registerAll([
        {
          id: process.env.QSYS_CORE_ID ?? "default",
          host,
          port: process.env.QSYS_PORT ? Number(process.env.QSYS_PORT) : 1710,
          username: process.env.QSYS_USERNAME || undefined,
          password: process.env.QSYS_PASSWORD || undefined,
          autoConnect: process.env.QSYS_AUTO_CONNECT !== "false",
          readOnly: process.env.QSYS_READ_ONLY === "true",
          maxGainDb: process.env.QSYS_MAX_GAIN_DB ? Number(process.env.QSYS_MAX_GAIN_DB) : undefined,
        },
      ]);
    }
    return [];
  }

  private async registerAll(configs: CoreConfig[]): Promise<Array<{ coreId: string; error: string }>> {
    // The last entry for an ID wins. Registering both would race two connections for one ID.
    const unique = [...new Map(configs.map((cfg) => [cfg.id, cfg])).values()];
    const results = await Promise.allSettled(unique.map((cfg) => this.registerCore(cfg)));
    results.forEach((result, i) => {
      // A Core in the config file is meant to be there, so keep trying one that was offline.
      const { id } = unique[i]!;
      const client = this.cores.get(id)?.client;
      if (result.status === "rejected" && client) this.superviseCore(id, client);
    });
    return results.flatMap((result, i) =>
      result.status === "rejected"
        ? [{ coreId: unique[i]!.id, error: (result.reason as Error).message }]
        : []
    );
  }

  async registerCore(config: CoreConfig): Promise<QrcEngineStatus | null> {
    const existing = this.cores.get(config.id);
    if (existing) {
      this.unsupervise(existing.client);
      await existing.client.disconnect();
    }

    const client = new QrcClient({
      host: config.host,
      port: config.port ?? 1710,
      username: config.username,
      password: config.password,
    });

    // Prevent unhandled EventEmitter errors from crashing the MCP server
    client.on("error", () => {});

    this.cores.set(config.id, { config, client });

    // Notify listeners before connect() so unsolicited initial EngineStatus events are captured
    for (const listener of this.registerListeners) {
      listener(config.id, client, config);
    }

    if (config.autoConnect !== false) {
      const status = await client.connect();
      // Removed or replaced while it was connecting.
      if (this.cores.get(config.id)?.client === client) this.superviseCore(config.id, client);
      else await client.disconnect();
      return status;
    }
    return null;
  }

  /**
   * Reconnects this Core whenever its connection drops, until it is disconnected on purpose or
   * replaced. Only the connection comes back: a command that was in flight has already failed
   * and is never sent again, and change groups have to be created anew.
   */
  private superviseCore(coreId: string, client: QrcClient): void {
    if (this.supervised.has(client)) return;
    this.supervised.set(client, { delayMs: this.reconnectMinMs, busy: false });
    client.on("close", () => {
      const state = this.supervised.get(client);
      if (!state || state.busy || state.timer) return;
      console.error(`[q-sys-mcp] Lost the connection to Core "${coreId}"; reconnecting.`);
      this.scheduleReconnect(coreId, client);
    });
    if (!client.isConnected) this.scheduleReconnect(coreId, client);
  }

  private scheduleReconnect(coreId: string, client: QrcClient): void {
    const state = this.supervised.get(client);
    if (!state) return;
    state.timer = setTimeout(async () => {
      state.timer = undefined;
      state.busy = true;
      try {
        await client.connect();
      } catch {
        // Handled below: still not connected.
      }
      state.busy = false;
      if (this.supervised.get(client) !== state) {
        await client.disconnect();
      } else if (client.isConnected) {
        state.delayMs = this.reconnectMinMs;
        console.error(`[q-sys-mcp] Reconnected to Core "${coreId}".`);
      } else {
        state.delayMs = Math.min(state.delayMs * 2, this.reconnectMaxMs);
        this.scheduleReconnect(coreId, client);
      }
    }, state.delayMs);
    state.timer.unref();
  }

  private unsupervise(client: QrcClient): void {
    clearTimeout(this.supervised.get(client)?.timer);
    this.supervised.delete(client);
  }

  async connect(config: CoreConfig): Promise<QrcEngineStatus | null> {
    return this.registerCore({ ...config, autoConnect: true });
  }

  async disconnect(coreId?: string): Promise<string[]> {
    if (coreId) {
      const entry = this.cores.get(coreId);
      if (!entry) {
        throw new Error(`Unknown Core ID "${coreId}".`);
      }
      this.unsupervise(entry.client);
      this.cores.delete(coreId);
      await entry.client.disconnect();
      return [coreId];
    }

    const ids = [...this.cores.keys()];
    const entries = [...this.cores.values()];
    this.cores.clear();
    for (const entry of entries) this.unsupervise(entry.client);
    await Promise.all(entries.map((entry) => entry.client.disconnect()));
    return ids;
  }

  resolveCore(coreId?: string): ManagedCore {
    if (coreId) {
      const found = this.cores.get(coreId);
      if (!found) {
        const available = [...this.cores.keys()].join(", ") || "(none)";
        throw new Error(`Core "${coreId}" is not connected. Available Cores: ${available}`);
      }
      return found;
    }

    if (this.cores.size === 1) {
      return [...this.cores.values()][0]!;
    }

    if (this.cores.size === 0) {
      throw new Error("No Q-SYS Core is connected. Call qsys_connect first.");
    }

    const available = [...this.cores.keys()].join(", ");
    throw new Error(
      `Multiple Q-SYS Cores are connected (${available}). Specify coreId in your tool call.`
    );
  }

  listCores(): Array<{
    id: string;
    host: string;
    port: number;
    connected: boolean;
    /** True while a dropped or offline Core is being retried in the background. */
    reconnecting: boolean;
    readOnly: boolean;
    maxGainDb?: number;
    lastEngineStatus: QrcEngineStatus | null;
  }> {
    return [...this.cores.values()].map(({ config, client }) => ({
      id: config.id,
      host: config.host,
      port: config.port ?? 1710,
      connected: client.isConnected,
      reconnecting: this.supervised.has(client) && !client.isConnected,
      readOnly: Boolean(config.readOnly),
      maxGainDb: config.maxGainDb,
      lastEngineStatus: client.lastEngineStatus,
    }));
  }

  assertWritable(core: ManagedCore, controlName?: string, value?: unknown): void {
    if (core.config.readOnly) {
      throw new Error(
        `Core "${core.config.id}" is configured in read-only mode. Refusing to modify ${controlName ?? "system state"}.`
      );
    }

    if (
      core.config.maxGainDb !== undefined &&
      controlName &&
      typeof value === "number" &&
      /(^|[._\s-])(gain|level|volume|trim)([._\s-]|$)/i.test(controlName) &&
      value > core.config.maxGainDb
    ) {
      throw new Error(
        `Safety guardrail: refusing to set "${controlName}" to ${value} dB (exceeds maxGainDb=${core.config.maxGainDb} dB on Core "${core.config.id}").`
      );
    }
  }

  private auditSeq = 1;

  recordAudit(entry: Omit<WriteAuditEntry, "id" | "timestamp">): WriteAuditEntry {
    const caller = entry.caller ?? this.defaultCaller;
    const oldValue = entry.oldValue !== undefined ? entry.oldValue : entry.previousValue;
    const full: WriteAuditEntry = {
      id: `audit-${String(this.auditSeq++).padStart(4, "0")}`,
      timestamp: new Date().toISOString(),
      ...entry,
      ...(caller !== undefined ? { caller } : {}),
      control: entry.control ?? entry.target,
      ...(oldValue !== undefined ? { oldValue } : {}),
    };
    this.auditLog.push(full);
    if (this.auditLog.length > this.maxAuditEntries) {
      this.auditLog.shift();
    }
    if (this.persistentAudit) {
      try {
        this.persistentAudit.append(full);
      } catch (err) {
        console.error(
          `[q-sys-mcp] Warning: failed to persist audit entry ${full.id} to ${this.persistentAudit.path} (${(err as Error).message}); entry retained in memory.`
        );
      }
    }
    return full;
  }

  getAuditLog(coreId?: string, limit = 50): WriteAuditEntry[] {
    const filtered = coreId
      ? this.auditLog.filter((e) => e.coreId === coreId)
      : this.auditLog;
    return filtered.slice(-limit);
  }

  /**
   * Rolls back reversible control/component writes by auditId, batchId, or last N entries.
   */
  async rollback(options: {
    coreId?: string;
    auditId?: string;
    batchId?: string;
    count?: number;
  }): Promise<{
    rolledBack: Array<{ auditId: string; target: string; restored: unknown }>;
    skipped: Array<{ auditId: string; reason: string }>;
  }> {
    const core = this.resolveCore(options.coreId);
    this.assertWritable(core, "rollback");

    let candidates = this.auditLog.filter(
      (e) =>
        e.coreId === core.config.id &&
        !e.rolledBack &&
        (e.action === "set_control" || e.action === "set_component")
    );

    if (options.auditId) {
      candidates = candidates.filter((e) => e.id === options.auditId);
    } else if (options.batchId) {
      candidates = candidates.filter((e) => e.batchId === options.batchId);
    } else {
      const count = Math.max(1, options.count ?? 1);
      candidates = candidates.slice(-count);
    }

    // Apply in reverse chronological order so stacked edits unwind cleanly
    const toRevert = [...candidates].reverse();
    const rolledBack: Array<{ auditId: string; target: string; restored: unknown }> = [];
    const skipped: Array<{ auditId: string; reason: string }> = [];

    for (const entry of toRevert) {
      if (!entry.previousValue) {
        skipped.push({ auditId: entry.id, reason: "No previousValue captured for this entry" });
        continue;
      }

      if (entry.action === "set_control") {
        const prev = entry.previousValue as { Value?: number; String?: string };
        const restoreVal = prev.Value !== undefined ? prev.Value : prev.String;
        if (restoreVal === undefined) {
          skipped.push({ auditId: entry.id, reason: "Previous control value was empty" });
          continue;
        }
        await core.client.setNamedControl(entry.target, restoreVal);
        entry.rolledBack = true;
        this.recordAudit({
          coreId: core.config.id,
          action: "rollback",
          target: entry.target,
          previousValue: entry.newValue,
          newValue: restoreVal,
          rolledBackAuditId: entry.id,
        });
        rolledBack.push({ auditId: entry.id, target: entry.target, restored: restoreVal });
      } else if (entry.action === "set_component") {
        const prev = entry.previousValue as {
          Controls?: Array<{ Name: string; Value?: number; String?: string }>;
        };
        const controlsToRestore = (prev.Controls ?? [])
          .filter((c) => c.Value !== undefined || c.String !== undefined)
          .map((c) => ({
            Name: c.Name,
            Value: c.Value !== undefined ? c.Value : c.String!,
          }));

        if (controlsToRestore.length === 0) {
          skipped.push({ auditId: entry.id, reason: "No previous component control values captured" });
          continue;
        }

        await core.client.setComponentValues(entry.target, controlsToRestore);
        entry.rolledBack = true;
        this.recordAudit({
          coreId: core.config.id,
          action: "rollback",
          target: entry.target,
          previousValue: entry.newValue,
          newValue: controlsToRestore,
          rolledBackAuditId: entry.id,
        });
        rolledBack.push({ auditId: entry.id, target: entry.target, restored: controlsToRestore });
      }
    }

    return { rolledBack, skipped };
  }
}
