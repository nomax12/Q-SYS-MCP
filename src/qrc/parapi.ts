import type { QrcClient } from "./client.js";

export interface PaPageSubmitOptions {
  mode: "message" | "live" | "delay" | "auto";
  station?: number;
  zones?: Array<number | string>;
  zoneTags?: string[];
  priority: number;
  originator?: string;
  description?: string;
  preamble?: string;
  message?: string;
  messageDelete?: boolean;
  start?: boolean;
  maxPageTime?: number;
  queueTimeout?: number;
  cancelDelay?: number;
}

export interface PaPageSubmitResult {
  PageID: number;
  CommandID?: number;
}

export function getMinAllowedPaPriority(): number {
  if (process.env.QSYS_PA_ALLOW_EMERGENCY === "true") {
    return 1;
  }
  const raw = process.env.QSYS_PA_MIN_PRIORITY;
  const parsed = raw ? Number.parseInt(raw, 10) : 3;
  if (!Number.isFinite(parsed) || parsed < 1) {
    return 3;
  }
  return parsed;
}

/**
 * Q-SYS PA Remote API (PARAPI) helpers over QRC JSON-RPC 2.0.
 */
export async function paGetConfig(client: QrcClient): Promise<unknown> {
  return client.send("PA.GetConfig", {});
}

export const paGetZones = paGetConfig;

export async function paSubmitPage(
  client: QrcClient,
  options: PaPageSubmitOptions
): Promise<PaPageSubmitResult> {
  const hasZones = Boolean(options.zones && options.zones.length > 0);
  const hasTags = Boolean(options.zoneTags && options.zoneTags.length > 0);
  if (!hasZones && !hasTags) {
    throw new Error(
      "Safety guardrail: specify at least one target in `zones` or `zoneTags` (all-zone paging without explicit targets is blocked)."
    );
  }

  if (options.mode === "message") {
    if (!options.message || !options.message.trim()) {
      throw new Error("`message` audio file path is required when mode='message'.");
    }
  } else {
    if (
      options.station === undefined ||
      !Number.isInteger(options.station) ||
      options.station < 1
    ) {
      throw new Error(
        `\`station\` (1-indexed integer) is required by Q-SYS PARAPI whenever mode="${options.mode}".`
      );
    }
  }

  const minPriority = getMinAllowedPaPriority();
  if (options.priority < minPriority) {
    throw new Error(
      `Safety guardrail: refusing PA page with priority=${options.priority} (highest priority in Q-SYS PARAPI is 1 / Emergency; configured floor QSYS_PA_MIN_PRIORITY=${minPriority}). Set QSYS_PA_ALLOW_EMERGENCY=true or raise QSYS_PA_MIN_PRIORITY to allow higher-priority pages.`
    );
  }

  const params: Record<string, unknown> = {
    Mode: options.mode,
    Priority: options.priority,
    Start: options.start ?? true,
  };
  if (options.station !== undefined) params.Station = options.station;
  if (hasZones) params.Zones = options.zones;
  if (hasTags) params.ZoneTags = options.zoneTags;
  if (options.originator) params.Originator = options.originator;
  if (options.description) params.Description = options.description;
  if (options.preamble) params.Preamble = options.preamble;
  if (options.message) params.Message = options.message;
  if (options.messageDelete !== undefined) params.MessageDelete = options.messageDelete;
  if (options.maxPageTime !== undefined) params.MaxPageTime = options.maxPageTime;
  if (options.queueTimeout !== undefined) params.QueueTimeout = options.queueTimeout;
  if (options.cancelDelay !== undefined) params.CancelDelay = options.cancelDelay;

  return client.send<PaPageSubmitResult>("PA.PageSubmit", params);
}

export async function paStartPage(client: QrcClient, pageId: number): Promise<unknown> {
  return client.send("PA.PageStart", { PageID: pageId });
}

export async function paStopPage(client: QrcClient, pageId: number): Promise<unknown> {
  return client.send("PA.PageStop", { PageID: pageId });
}

export async function paCancelPage(client: QrcClient, pageId: number): Promise<unknown> {
  return client.send("PA.PageCancel", { PageID: pageId });
}

export async function paZoneStatusConfigure(
  client: QrcClient,
  enabled: boolean
): Promise<unknown> {
  return client.send("PA.ZoneStatusConfigure", { Enabled: enabled });
}
