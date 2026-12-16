import http from "node:http";
import https from "node:https";
import dns from "node:dns";
import net from "node:net";
import type { CoreManager } from "../qrc/manager.js";
import type { QrcClient } from "../qrc/client.js";
import { QSYS_STATUS_LABELS, QsysStatusCode, type QrcEngineStatus } from "../qrc/types.js";

export interface AlertWebhookConfig {
  id: string;
  url: string;
  coreId?: string;
  headers?: Record<string, string>;
  /** Minimum ms between duplicate fault transition alerts for the same Core+StatusCode (default 60s). */
  cooldownMs?: number;
  /** Optional interval in ms to re-send persistent fault reminders on routine polls (disabled by default). */
  repeatIntervalMs?: number;
  /** Also send a webhook when a faulted Core returns to OK (default true). */
  notifyOnRecovery?: boolean;
}

export interface AlertEventPayload {
  event: "qsys_fault" | "qsys_recovery";
  timestamp: string;
  coreId: string;
  host: string;
  platform: string;
  designName: string;
  statusCode: number;
  statusLabel: string;
  statusString: string;
  previousStatusCode: number | null;
}

export interface AlertWebhookManagerOptions {
  allowPrivateUrls?: boolean;
}

function parseMappedIpv4(ip: string): string | null {
  const cleaned = ip.replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  if (net.isIPv4(cleaned)) return cleaned;
  if (cleaned.startsWith("::ffff:")) {
    const tail = cleaned.slice("::ffff:".length);
    if (net.isIPv4(tail)) return tail;
    const hexMatch = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexMatch) {
      const hi = Number.parseInt(hexMatch[1]!, 16);
      const lo = Number.parseInt(hexMatch[2]!, 16);
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    }
  }
  return null;
}

function expandIpv6Words(ip: string): number[] | null {
  const cleaned = ip.replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  if (!net.isIPv6(cleaned)) return null;
  const halves = cleaned.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const expandSide = (parts: string[]) => {
    const out: number[] = [];
    for (const p of parts) {
      if (p.includes(".")) {
        const octets = p.split(".").map(Number);
        if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
          return null;
        }
        out.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
      } else {
        out.push(Number.parseInt(p, 16));
      }
    }
    return out;
  };
  const lw = expandSide(left);
  const rw = expandSide(right);
  if (!lw || !rw) return null;
  const zeros = Math.max(0, 8 - lw.length - rw.length);
  return [...lw, ...Array<number>(zeros).fill(0), ...rw];
}

function classifyWebhookIp(ip: string): "always_block" | "private" | "public" {
  const ipv4 = parseMappedIpv4(ip);
  if (ipv4) {
    const [a = 0, b = 0] = ipv4.split(".").map(Number);
    if (a === 0 || (a === 169 && b === 254)) return "always_block";
    if (
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return "private";
    }
    return "public";
  }

  const words = expandIpv6Words(ip);
  if (words && words.length === 8) {
    const isAllZero = words.every((w) => w === 0);
    if (isAllZero) return "always_block";
    const isLoopback = words.slice(0, 7).every((w) => w === 0) && words[7] === 1;
    if (isLoopback) return "private";
    const g0 = words[0]!;
    if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00) return "always_block";
    if ((g0 & 0xfe00) === 0xfc00) return "private";
  }

  return "public";
}

function validateWebhookUrlSync(targetUrl: string, allowPrivate: boolean): URL {
  const parsed = new URL(targetUrl);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported webhook URL protocol "${parsed.protocol}" (expected http or https).`);
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!hostname) {
    throw new Error("Webhook URL hostname is empty.");
  }
  if (hostname === "metadata.google.internal" || hostname.endsWith(".metadata.google.internal")) {
    throw new Error(`SSRF guard: blocked webhook metadata host "${hostname}".`);
  }
  if (!allowPrivate && (hostname === "localhost" || hostname.endsWith(".localhost"))) {
    throw new Error(
      `SSRF guard: blocked private/loopback webhook host "${hostname}" (set QSYS_ALLOW_PRIVATE_WEBHOOKS=true to override).`
    );
  }
  if (net.isIP(hostname) !== 0) {
    const cls = classifyWebhookIp(hostname);
    if (cls === "always_block") {
      throw new Error(`SSRF guard: blocked webhook link-local/metadata/unspecified address "${hostname}".`);
    }
    if (cls === "private" && !allowPrivate) {
      throw new Error(
        `SSRF guard: blocked private/loopback webhook address "${hostname}" (set QSYS_ALLOW_PRIVATE_WEBHOOKS=true to override).`
      );
    }
  }
  return parsed;
}

async function assertSafeWebhookUrl(targetUrl: string, allowPrivate: boolean): Promise<URL> {
  const parsed = validateWebhookUrlSync(targetUrl, allowPrivate);
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (net.isIP(hostname) === 0) {
    const addrs = await dns.promises.lookup(hostname, { all: true });
    for (const entry of addrs) {
      const cls = classifyWebhookIp(entry.address);
      if (cls === "always_block") {
        throw new Error(
          `SSRF guard: webhook hostname "${hostname}" resolved to blocked address "${entry.address}".`
        );
      }
      if (cls === "private" && !allowPrivate) {
        throw new Error(
          `SSRF guard: webhook hostname "${hostname}" resolved to private/loopback address "${entry.address}" (set QSYS_ALLOW_PRIVATE_WEBHOOKS=true to override).`
        );
      }
    }
  }
  return parsed;
}

export function redactWebhookConfig(config: AlertWebhookConfig): AlertWebhookConfig {
  if (!config.headers) return { ...config };
  const redactedHeaders: Record<string, string> = {};
  for (const key of Object.keys(config.headers)) {
    redactedHeaders[key] = "***REDACTED***";
  }
  return { ...config, headers: redactedHeaders };
}

/**
 * Watches unsolicited QRC EngineStatus transitions on attached Cores and dispatches
 * JSON webhook alerts (compatible with Home Assistant, Slack, Discord, PagerDuty, ServiceNow).
 */
export class AlertWebhookManager {
  private webhooks = new Map<string, AlertWebhookConfig>();
  private lastStatusByCore = new Map<string, number>();
  private lastDispatchedAt = new Map<string, number>();
  private attachedClients = new WeakSet<QrcClient>();
  private boundManagers = new WeakSet<CoreManager>();

  constructor(private readonly options: AlertWebhookManagerOptions = {}) {}

  private isPrivateAllowed(): boolean {
    return (
      Boolean(this.options.allowPrivateUrls) ||
      process.env.QSYS_ALLOW_PRIVATE_WEBHOOKS === "true"
    );
  }

  bindManager(manager: CoreManager): void {
    if (this.boundManagers.has(manager)) return;
    this.boundManagers.add(manager);
    manager.onCoreRegistered((coreId, client) => {
      this.attachClient(coreId, client);
    });
  }

  addWebhook(config: AlertWebhookConfig): AlertWebhookConfig {
    validateWebhookUrlSync(config.url, this.isPrivateAllowed());
    this.webhooks.set(config.id, {
      cooldownMs: 60_000,
      notifyOnRecovery: true,
      ...config,
    });
    return this.webhooks.get(config.id)!;
  }

  removeWebhook(id: string): boolean {
    return this.webhooks.delete(id);
  }

  listWebhooks(options?: { redactHeaders?: boolean }): AlertWebhookConfig[] {
    const items = [...this.webhooks.values()];
    return options?.redactHeaders ? items.map(redactWebhookConfig) : items;
  }

  attachClient(coreId: string, client: QrcClient): void {
    if (this.attachedClients.has(client)) return;
    this.attachedClients.add(client);

    client.on("engineStatus", (status: QrcEngineStatus) => {
      this.handleEngineStatus(coreId, client.host, status).catch(() => {});
    });
  }

  async handleEngineStatus(
    coreId: string,
    host: string,
    status: QrcEngineStatus
  ): Promise<Array<{ webhookId: string; ok: boolean; statusCode?: number; error?: string }>> {
    const code = Math.round(status.Status?.Code ?? QsysStatusCode.OK);
    const prev = this.lastStatusByCore.get(coreId) ?? null;
    this.lastStatusByCore.set(coreId, code);

    const transitioned = prev !== code;
    const isFault = code !== QsysStatusCode.OK;
    const isRecovery = !isFault && prev !== null && prev !== QsysStatusCode.OK;

    if (!isFault && !isRecovery) return [];

    const payload: AlertEventPayload = {
      event: isFault ? "qsys_fault" : "qsys_recovery",
      timestamp: new Date().toISOString(),
      coreId,
      host,
      platform: status.Platform,
      designName: status.DesignName,
      statusCode: code,
      statusLabel: QSYS_STATUS_LABELS[code] ?? `Code ${code}`,
      statusString: status.Status?.String ?? "",
      previousStatusCode: prev,
    };

    const now = Date.now();
    const eligible: AlertWebhookConfig[] = [];

    for (const wh of this.webhooks.values()) {
      if (wh.coreId && wh.coreId !== coreId) continue;
      if (isRecovery && wh.notifyOnRecovery === false) continue;

      const dedupeKey = `${wh.id}|${coreId}|${code}`;
      const lastSent = this.lastDispatchedAt.get(dedupeKey) ?? 0;

      if (isFault && !transitioned) {
        // Non-transition updates (e.g. routine StatusGet polls) only re-fire when repeatIntervalMs is opted in
        if (!wh.repeatIntervalMs || wh.repeatIntervalMs <= 0) {
          continue;
        }
        if (now - lastSent < wh.repeatIntervalMs) {
          continue;
        }
      } else if (now - lastSent < (wh.cooldownMs ?? 60_000)) {
        continue;
      }

      this.lastDispatchedAt.set(dedupeKey, now);
      eligible.push(wh);
    }

    if (eligible.length === 0) return [];

    const settled = await Promise.allSettled(
      eligible.map(async (wh) => {
        const outcome = await this.postJson(wh.url, payload, wh.headers ?? {});
        return { webhookId: wh.id, ...outcome };
      })
    );

    return settled.map((entry, idx) =>
      entry.status === "fulfilled"
        ? entry.value
        : {
            webhookId: eligible[idx]!.id,
            ok: false,
            error:
              entry.reason instanceof Error ? entry.reason.message : String(entry.reason),
          }
    );
  }

  private async postJson(
    targetUrl: string,
    payload: unknown,
    extraHeaders: Record<string, string>
  ): Promise<{ ok: boolean; statusCode?: number; error?: string }> {
    let parsed: URL;
    try {
      parsed = await assertSafeWebhookUrl(targetUrl, this.isPrivateAllowed());
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }

    return new Promise((resolve) => {
      let settled = false;
      const done = (result: { ok: boolean; statusCode?: number; error?: string }) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      const body = JSON.stringify(payload);
      const transport = parsed.protocol === "https:" ? https : http;
      const req = transport.request(
        parsed,
        {
          method: "POST",
          timeout: 5000,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(body, "utf8")),
            "User-Agent": "q-sys-mcp/0.1.0",
            ...extraHeaders,
          },
        },
        (res) => {
          res.on("error", (err) => done({ ok: false, error: err.message }));
          res.on("aborted", () => done({ ok: false, error: "Webhook response aborted" }));
          res.resume();
          const sc = res.statusCode ?? 0;
          done({ ok: sc >= 200 && sc < 300, statusCode: sc });
        }
      );

      req.on("timeout", () => {
        req.destroy();
        done({ ok: false, error: "Webhook request timed out" });
      });
      req.on("error", (err) => {
        done({ ok: false, error: err.message });
      });
      req.write(body);
      req.end();
    });
  }
}
