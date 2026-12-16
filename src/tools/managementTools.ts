import crypto from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CoreManager } from "../qrc/manager.js";
import { QsysStatusCode } from "../qrc/types.js";
import { collectSystemHealth } from "../diagnostics/analyzer.js";
import { CoreManagerApiClient } from "../management/coreManagerApi.js";
import {
  reconcileQdpWithMissingComponents,
  scanQdpDevices,
} from "../discovery/qdpScanner.js";

function jsonResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text" as const, text: `Error: ${message}` }],
  };
}

const targetCoreFields = {
  coreId: z
    .string()
    .optional()
    .describe("ID of a connected Core (reuses its host, credentials, and TLS/readOnly policy). Optional if `host` is passed directly."),
  host: z
    .string()
    .optional()
    .describe("Direct IP/hostname of the Q-SYS Core. If it matches a registered Core, that Core's readOnly policy is still enforced; writes to unknown hosts require QSYS_ALLOW_UNMANAGED_WRITES=true."),
  port: z.number().int().min(1).max(65535).optional().describe("Core Manager HTTPS/HTTP port (default 443 for https, 80 for http)."),
  scheme: z.enum(["https", "http"]).default("https").describe("Protocol scheme (default https)."),
  username: z.string().optional().describe("Optional Core Manager Access Control username."),
  password: z.string().optional().describe("Optional Core Manager Access Control password."),
  tlsVerify: z.boolean().optional().describe("Verify TLS certificate (default false for Q-SYS self-signed certs, or true if caCertPath is configured)."),
};

export interface ResolvedApiContext {
  api: CoreManagerApiClient;
  auditCoreId: string;
}

export function resolveApiClient(
  manager: CoreManager,
  clientCache: Map<string, CoreManagerApiClient>,
  args: {
    coreId?: string;
    host?: string;
    port?: number;
    scheme?: "https" | "http";
    username?: string;
    password?: string;
    tlsVerify?: boolean;
  },
  requireWritable = false
): ResolvedApiContext {
  const scheme = args.scheme ?? "https";
  let targetHost: string;
  let username = args.username;
  let password = args.password;
  let rejectUnauthorized = args.tlsVerify;
  let caCertPath: string | undefined;
  let auditCoreId: string;

  if (args.host) {
    // Check all registered Cores matching the supplied host so readOnly cannot be bypassed
    // even when multiple Cores share the same host (e.g. tunnels/emulators on different ports).
    const normHost = args.host.trim().toLowerCase();
    const matchingCores = manager
      .listCores()
      .filter((c) => c.host.trim().toLowerCase() === normHost);

    if (matchingCores.length > 0) {
      if (requireWritable) {
        for (const mc of matchingCores) {
          manager.assertWritable(manager.resolveCore(mc.id), "CoreManagerAPI");
        }
      }
      const managed = manager.resolveCore(matchingCores[0]!.id);
      targetHost = managed.config.host;
      username = username ?? managed.config.username;
      password = password ?? managed.config.password;
      rejectUnauthorized = rejectUnauthorized ?? managed.config.tlsVerify;
      caCertPath = managed.config.caCertPath;
      auditCoreId = managed.config.id;
    } else {
      if (requireWritable && process.env.QSYS_ALLOW_UNMANAGED_WRITES !== "true") {
        throw new Error(
          `Refusing Core Manager write to unmanaged host "${args.host}". Connect this Core via qsys_connect first, or set QSYS_ALLOW_UNMANAGED_WRITES=true to allow writes to unregistered hosts.`
        );
      }
      targetHost = args.host;
      auditCoreId = `unmanaged:${args.host}`;
    }
  } else {
    const managed = manager.resolveCore(args.coreId);
    if (requireWritable) {
      manager.assertWritable(managed, "CoreManagerAPI");
    }
    targetHost = managed.config.host;
    username = username ?? managed.config.username;
    password = password ?? managed.config.password;
    rejectUnauthorized = rejectUnauthorized ?? managed.config.tlsVerify;
    caCertPath = managed.config.caCertPath;
    auditCoreId = managed.config.id;
  }

  const effectivePort = args.port ?? (scheme === "https" ? 443 : 80);
  const pwHash = crypto.createHash("sha256").update(password ?? "").digest("hex");
  const cacheKey = `${scheme}://${targetHost}:${effectivePort}|${username ?? ""}|${pwHash}|${String(rejectUnauthorized ?? "")}|${caCertPath ?? ""}`;

  let api = clientCache.get(cacheKey);
  if (!api) {
    api = new CoreManagerApiClient({
      host: targetHost,
      port: effectivePort,
      scheme,
      username,
      password,
      rejectUnauthorized,
      caCertPath,
    });
    clientCache.set(cacheKey, api);
  }

  return { api, auditCoreId };
}

export function registerManagementAndDiscoveryTools(
  server: McpServer,
  manager: CoreManager
): void {
  // Cache CoreManagerApiClient instances per target Core so keep-alive connections & Bearer tokens are reused
  const clientCache = new Map<string, CoreManagerApiClient>();

  // --- Core Manager REST API Tools ---

  server.tool(
    "qsys_core_info",
    "[Experimental — internal Core Manager API] Retrieve Q-SYS Core system metadata via GET /api/v0/cores/self. Not part of the public Management API docs; firmware support may vary.",
    targetCoreFields,
    async (args) => {
      try {
        const { api } = resolveApiClient(manager, clientCache, args, false);
        const info = await api.getCoreInfo();
        return jsonResult({ host: api.host, info });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_set_id_mode",
    "[Experimental — internal Core Manager API] Enable or disable the Q-SYS Core's front-panel ID LED (PUT /api/v0/cores/self/config/id_mode) to locate a Core in an AV rack. Enforces readOnly guardrails and logs to the audit trail.",
    {
      ...targetCoreFields,
      enabled: z.boolean().describe("True to flash/enable the Core ID LED; false to turn it off."),
    },
    async (args) => {
      try {
        const { api, auditCoreId } = resolveApiClient(manager, clientCache, args, true);
        let previousValue: unknown;
        try {
          previousValue = await api.getIdMode();
        } catch {
          // Best-effort capture
        }
        const result = await api.setIdMode(args.enabled);
        manager.recordAudit({
          coreId: auditCoreId,
          action: "core_manager",
          target: "config/id_mode",
          previousValue,
          newValue: result,
        });
        return jsonResult({ host: api.host, idMode: result });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_get_network_config",
    "[Experimental — internal Core Manager API] Inspect Q-SYS Core network interfaces (LAN A/B IP, DHCP/static, hostname, DNS) via GET /api/v0/cores/self/config/network.",
    targetCoreFields,
    async (args) => {
      try {
        const { api } = resolveApiClient(manager, clientCache, args, false);
        const network = await api.getNetworkConfig();
        return jsonResult({ host: api.host, network });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_list_media",
    "List audio files and folders inside the Q-SYS Core's /media directory via Core Manager REST API.",
    {
      ...targetCoreFields,
      mediaPath: z
        .string()
        .optional()
        .describe("Optional subfolder path under /media (e.g. 'Audio' or 'CustomFolder'). Omit for root /media."),
    },
    async (args) => {
      try {
        const { api } = resolveApiClient(manager, clientCache, args, false);
        const resources = await api.listMedia(args.mediaPath);
        return jsonResult({ host: api.host, path: args.mediaPath ?? "/", resources });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_manage_media",
    "Create a custom folder or delete a file/folder in the Q-SYS Core's /media storage via Core Manager REST API. Enforces readOnly guardrails and records changes in the audit log.",
    {
      ...targetCoreFields,
      action: z.enum(["create_folder", "delete"]).describe("Operation to perform."),
      mediaPath: z.string().describe("Target path (parent folder for create_folder, or full resource path for delete)."),
      folderName: z.string().optional().describe("Name of the new folder (required when action='create_folder')."),
    },
    async (args) => {
      try {
        const { api, auditCoreId } = resolveApiClient(manager, clientCache, args, true);
        if (args.action === "create_folder") {
          if (!args.folderName) throw new Error("folderName is required when action='create_folder'.");
          const created = await api.createMediaFolder(args.mediaPath, args.folderName);
          manager.recordAudit({
            coreId: auditCoreId,
            action: "core_manager",
            target: `media:${args.mediaPath}/${args.folderName}`,
            newValue: { action: "create_folder", folderName: args.folderName },
          });
          return jsonResult({ host: api.host, action: "create_folder", created });
        }

        let previousValue: unknown;
        try {
          previousValue = await api.listMedia(args.mediaPath);
        } catch {
          // Best-effort metadata capture before delete
        }
        await api.deleteMedia(args.mediaPath);
        manager.recordAudit({
          coreId: auditCoreId,
          action: "core_manager",
          target: `media:${args.mediaPath}`,
          previousValue,
          newValue: { action: "delete" },
        });
        return jsonResult({ host: api.host, action: "delete", deletedPath: args.mediaPath });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    "qsys_manage_playlists",
    "List, inspect, create, append tracks (add_media), replace/update, or delete audio playlists on the Q-SYS Core via Core Manager REST API. WARNING: action='update' with mediaPaths REPLACES the entire playlist's media array; use action='add_media' to append tracks safely.",
    {
      ...targetCoreFields,
      action: z
        .enum(["list", "get", "create", "add_media", "update", "delete"])
        .describe("Playlist operation. Use 'add_media' to append tracks; 'update' replaces the full media list."),
      playlistId: z.string().optional().describe("Playlist UUID (required for get, add_media, update, delete)."),
      name: z.string().optional().describe("Playlist name (for create or update)."),
      mediaPaths: z.array(z.string()).optional().describe("Array of /media file paths (for create, add_media, or update)."),
    },
    async (args) => {
      try {
        const requireWrite = args.action !== "list" && args.action !== "get";
        const { api, auditCoreId } = resolveApiClient(manager, clientCache, args, requireWrite);

        switch (args.action) {
          case "list":
            return jsonResult({ host: api.host, playlists: await api.listPlaylists() });
          case "get":
            if (!args.playlistId) throw new Error("playlistId is required for action='get'.");
            return jsonResult({ host: api.host, playlist: await api.getPlaylist(args.playlistId) });
          case "create": {
            if (!args.name) throw new Error("name is required for action='create'.");
            const created = await api.createPlaylist(args.name, args.mediaPaths ?? []);
            manager.recordAudit({
              coreId: auditCoreId,
              action: "core_manager",
              target: `media_playlists:${args.name}`,
              newValue: { action: "create", name: args.name, mediaPaths: args.mediaPaths ?? [] },
            });
            return jsonResult({ host: api.host, created });
          }
          case "add_media": {
            if (!args.playlistId) throw new Error("playlistId is required for action='add_media'.");
            if (!args.mediaPaths || args.mediaPaths.length === 0) {
              throw new Error("mediaPaths (non-empty) is required for action='add_media'.");
            }
            const added = await api.addPlaylistMedia(args.playlistId, args.mediaPaths);
            manager.recordAudit({
              coreId: auditCoreId,
              action: "core_manager",
              target: `media_playlists:${args.playlistId}`,
              newValue: { action: "add_media", mediaPaths: args.mediaPaths },
            });
            return jsonResult({ host: api.host, playlistId: args.playlistId, added });
          }
          case "update": {
            if (!args.playlistId) throw new Error("playlistId is required for action='update'.");
            if (args.name === undefined && args.mediaPaths === undefined) {
              throw new Error(
                "At least one of `name` or `mediaPaths` is required for action='update'."
              );
            }
            if (args.name !== undefined && !args.name.trim()) {
              throw new Error("Playlist `name` cannot be empty.");
            }
            let previousValue: unknown;
            try {
              previousValue = await api.getPlaylist(args.playlistId);
            } catch {
              // Best-effort capture
            }
            const payload = {
              ...(args.name !== undefined ? { name: args.name.trim() } : {}),
              ...(args.mediaPaths !== undefined
                ? { media: args.mediaPaths.map((p) => ({ path: p })) }
                : {}),
            };
            const updated = await api.updatePlaylist(args.playlistId, payload);
            manager.recordAudit({
              coreId: auditCoreId,
              action: "core_manager",
              target: `media_playlists:${args.playlistId}`,
              previousValue,
              newValue: { action: "update", ...payload },
            });
            return jsonResult({ host: api.host, updated });
          }
          case "delete": {
            if (!args.playlistId) throw new Error("playlistId is required for action='delete'.");
            let previousValue: unknown;
            try {
              previousValue = await api.getPlaylist(args.playlistId);
            } catch {
              // Best-effort capture
            }
            await api.deletePlaylist(args.playlistId);
            manager.recordAudit({
              coreId: auditCoreId,
              action: "core_manager",
              target: `media_playlists:${args.playlistId}`,
              previousValue,
              newValue: { action: "delete" },
            });
            return jsonResult({ host: api.host, deleted: args.playlistId });
          }
        }
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  // --- QDP Multicast LAN Discovery Tool ---

  server.tool(
    "qsys_discover_lan_devices",
    "Listen on Q-SYS Discovery Protocol (QDP) UDP multicast (224.0.23.175:2467) to discover Q-SYS Cores and peripherals on the LAN. Optionally cross-references discovered devices against Missing components on a connected Core in parallel to catch hostname typos, subnet/VLAN mismatches, or powered-off hardware.",
    {
      durationMs: z
        .number()
        .int()
        .min(200)
        .max(15000)
        .default(2500)
        .describe("How long to listen for QDP beacons in milliseconds (default 2500ms; devices beacon ~1/sec)."),
      port: z.number().int().min(1).max(65535).default(2467).describe("QDP UDP port (default 2467)."),
      interfaceAddress: z
        .string()
        .optional()
        .describe("Local NIC IP address on the AV/Q-LAN VLAN to join multicast on (strongly recommended on multi-NIC hosts so the OS doesn't bind the wrong interface)."),
      reconcileWithCoreId: z
        .string()
        .optional()
        .describe("Optional connected Core ID to cross-reference QDP devices against Missing/Not Present components."),
    },
    async ({ durationMs, port, interfaceAddress, reconcileWithCoreId }) => {
      try {
        const qdpPromise = scanQdpDevices({ durationMs, port, interfaceAddress });

        if (!reconcileWithCoreId) {
          const devices = await qdpPromise;
          return jsonResult({ discoveredCount: devices.length, devices });
        }

        // Run QDP scan and Core health check concurrently to minimize total latency
        const { client } = manager.resolveCore(reconcileWithCoreId);
        const [devices, health] = await Promise.all([
          qdpPromise,
          collectSystemHealth(client),
        ]);

        const missing = health.components
          .filter(
            (c) =>
              c.statusCode === QsysStatusCode.Missing ||
              c.statusCode === QsysStatusCode.NotPresent
          )
          .map((c) => ({ name: c.name, type: c.type }));

        const reconciliation = reconcileQdpWithMissingComponents(missing, devices);
        return jsonResult({
          discoveredCount: devices.length,
          devices,
          missingComponentReconciliation: reconciliation,
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}
