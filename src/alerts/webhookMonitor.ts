import http from "node:http";
import https from "node:https";
import type { QrcClient } from "../qrc/client.js";
import { QSYS_STATUS_LABELS, QsysStatusCode, type QrcEngineStatus } from "../qrc/types.js";

export interface AlertWebhookConfig {
  id: string;
  url: string;
  coreId?: string;
  headers?: Record<string, string>;
  /** Minimum ms between duplicate alerts for the same Core+StatusCode (default 60s). */
  cooldownMs?: number;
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

/**
 * Watches unsolicited QRC EngineStatus transitions on attached Cores and dispatches
 * JSON webhook alerts (compatible with Home Assistant, Slack, Discord, PagerDuty, ServiceNow).
 */
export class AlertWebhookManager {
  private webhooks = new Map<string, AlertWebhookConfig>();
  private lastStatusByCore = new Map<string, number>();
  private lastDispatchedAt = new Map<string, number>();
  private attachedClients = new WeakSet<QrcClient>();

  addWebhook(config: AlertWebhookConfig): AlertWebhookConfig {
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

  listWebhooks(): AlertWebhookConfig[] {
    return [...this.webhooks.values()];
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

    const results: Array<{ webhookId: string; ok: boolean; statusCode?: number; error?: string }> = [];
    const now = Date.now();

    for (const wh of this.webhooks.values()) {
      if (wh.coreId && wh.coreId !== coreId) continue;
      if (isRecovery && wh.notifyOnRecovery === false) continue;

      const dedupeKey = `${wh.id}|${coreId}|${code}`;
      const lastSent = this.lastDispatchedAt.get(dedupeKey) ?? 0;
      if (now - lastSent < (wh.cooldownMs ?? 60_000)) {
        continue;
      }

      this.lastDispatchedAt.set(dedupeKey, now);
      const outcome = await this.postJson(wh.url, payload, wh.headers ?? {});
      results.push({ webhookId: wh.id, ...outcome });
    }

    return results;
  }

  private postJson(
    targetUrl: string,
    payload: unknown,
    extraHeaders: Record<string, string>
  ): Promise<{ ok: boolean; statusCode?: number; error?: string }> {
    return new Promise((resolve) => {
      let parsed: URL;
      try {
        parsed = new URL(targetUrl);
      } catch (err) {
        resolve({ ok: false, error: `Invalid webhook URL: ${(err as Error).message}` });
        return;
      }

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
          res.resume();
          const sc = res.statusCode ?? 0;
          resolve({ ok: sc >= 200 && sc < 300, statusCode: sc });
        }
      );

      req.on("timeout", () => {
        req.destroy();
        resolve({ ok: false, error: "Webhook request timed out" });
      });
      req.on("error", (err) => {
        resolve({ ok: false, error: err.message });
      });
      req.write(body);
      req.end();
    });
  }
}
