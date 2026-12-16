import fs from "node:fs";
import { QrcClient } from "./client.js";
import type { CoreConfig, QrcEngineStatus, WriteAuditEntry } from "./types.js";

export interface ManagedCore {
  config: CoreConfig;
  client: QrcClient;
}

/**
 * Manages multiple named Q-SYS Core QRC connections, safety guardrails, and write audit logs.
 */
export class CoreManager {
  private cores = new Map<string, ManagedCore>();
  private auditLog: WriteAuditEntry[] = [];
  private readonly maxAuditEntries = 200;

  async loadFromEnvironment(): Promise<void> {
    const configPath = process.env.QSYS_CORES_CONFIG;
    if (configPath && fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, "utf8");
      const parsed = JSON.parse(raw) as { cores?: CoreConfig[] };
      for (const cfg of parsed.cores ?? []) {
        await this.registerCore(cfg);
      }
      return;
    }

    const host = process.env.QSYS_HOST;
    if (host) {
      await this.registerCore({
        id: process.env.QSYS_CORE_ID ?? "default",
        host,
        port: process.env.QSYS_PORT ? Number(process.env.QSYS_PORT) : 1710,
        username: process.env.QSYS_USERNAME || undefined,
        password: process.env.QSYS_PASSWORD || undefined,
        autoConnect: process.env.QSYS_AUTO_CONNECT !== "false",
        readOnly: process.env.QSYS_READ_ONLY === "true",
        maxGainDb: process.env.QSYS_MAX_GAIN_DB ? Number(process.env.QSYS_MAX_GAIN_DB) : undefined,
      });
    }
  }

  async registerCore(config: CoreConfig): Promise<QrcEngineStatus | null> {
    const existing = this.cores.get(config.id);
    if (existing) {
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

    if (config.autoConnect !== false) {
      return client.connect();
    }
    return null;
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
      await entry.client.disconnect();
      this.cores.delete(coreId);
      return [coreId];
    }

    const ids = [...this.cores.keys()];
    await Promise.all([...this.cores.values()].map((entry) => entry.client.disconnect()));
    this.cores.clear();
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
    readOnly: boolean;
    maxGainDb?: number;
    lastEngineStatus: QrcEngineStatus | null;
  }> {
    return [...this.cores.values()].map(({ config, client }) => ({
      id: config.id,
      host: config.host,
      port: config.port ?? 1710,
      connected: client.isConnected,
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

  recordAudit(entry: Omit<WriteAuditEntry, "timestamp">): void {
    this.auditLog.push({
      timestamp: new Date().toISOString(),
      ...entry,
    });
    if (this.auditLog.length > this.maxAuditEntries) {
      this.auditLog.shift();
    }
  }

  getAuditLog(coreId?: string, limit = 50): WriteAuditEntry[] {
    const filtered = coreId
      ? this.auditLog.filter((e) => e.coreId === coreId)
      : this.auditLog;
    return filtered.slice(-limit);
  }
}
