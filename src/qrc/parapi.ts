import type { QrcClient } from "./client.js";

export interface PaPageSubmitOptions {
  mode: "message" | "live";
  zones?: number[];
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

/**
 * Q-SYS PA Remote API (PARAPI) helpers over QRC JSON-RPC 2.0.
 */
export async function paGetZones(client: QrcClient): Promise<unknown> {
  return client.send("PA.GetZones", {});
}

export async function paSubmitPage(
  client: QrcClient,
  options: PaPageSubmitOptions
): Promise<PaPageSubmitResult> {
  const params: Record<string, unknown> = {
    Mode: options.mode,
    Priority: options.priority,
    Start: options.start ?? true,
  };
  if (options.zones && options.zones.length > 0) params.Zones = options.zones;
  if (options.zoneTags && options.zoneTags.length > 0) params.ZoneTags = options.zoneTags;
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
