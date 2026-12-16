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
    .describe("ID of a connected Core (reuses its host and credentials). Optional if `host` is passed directly."),
  host: z
    .string()
    .optional()
    .describe("Direct IP/hostname of the Q-SYS Core (use when Core Manager is accessed without an active QRC connection)."),
  port: z.number().int().min(1).max(65535).optional().describe("Core Manager HTTPS/HTTP port (default 443 for https, 80 for http)."),
  scheme: z.enum(["https", "http"]).default("https").describe("Protocol scheme (default https)."),
  username: z.string().optional().describe("Optional Core Manager Access Control username."),
  password: z.string().optional().describe("Optional Core Manager Access Control password."),
};

function resolveApiClient(
  manager: CoreManager,
  args: {
    coreId?: string;
    host?: string;
    port?: number;
    scheme?: "https" | "http";
    username?: string;
    password?: string;
  },
  requireWritable = false
): CoreManagerApiClient {
  if (args.host) {
    return new CoreManagerApiClient({
      host: args.host,
      port: args.port,
      scheme: args.scheme ?? "https",
      username: args.username,
      password: args.password,
    });
  }

  const core = manager.resolveCore(args.coreId);
  if (requireWritable) {
    manager.assertWritable(core, "CoreManagerAPI");
  }

  return new CoreManagerApiClient({
    host: core.config.host,
    port: args.port,
    scheme: args.scheme ?? "https",
    username: args.username ?? core.config.username,
    password: args.password ?? core.config.password,
  });
}

export function registerManagementAndDiscoveryTools(
  server: McpServer,
  manager: CoreManager
): void {
  // --- Core Manager REST API Tools ---

  server.tool(
    "qsys_core_info",
    "Retrieve Q-SYS Core system metadata via Core Manager REST API (/api/v0/cores/self).",
    targetCoreFields,
    async (args) => {
      const api = resolveApiClient(manager, args, false);
      try {
        const info = await api.getCoreInfo();
        return jsonResult({ host: api.host, info });
      } catch (err) {
        return errorResult(err);
      } finally {
        await api.logout().catch(() => {});
      }
    }
  );

  server.tool(
    "qsys_set_id_mode",
    "Enable or disable the Q-SYS Core's front-panel ID LED (/api/v0/cores/self/config/id_mode) to help physically locate a Core in an AV rack.",
    {
      ...targetCoreFields,
      enabled: z.boolean().describe("True to flash/enable the Core ID LED; false to turn it off."),
    },
    async (args) => {
      const api = resolveApiClient(manager, args, true);
      try {
        const result = await api.setIdMode(args.enabled);
        return jsonResult({ host: api.host, idMode: result });
      } catch (err) {
        return errorResult(err);
      } finally {
        await api.logout().catch(() => {});
      }
    }
  );

  server.tool(
    "qsys_get_network_config",
    "Inspect Q-SYS Core network interfaces (LAN A/B IP, DHCP/static, hostname, DNS) via Core Manager REST API.",
    targetCoreFields,
    async (args) => {
      const api = resolveApiClient(manager, args, false);
      try {
        const network = await api.getNetworkConfig();
        return jsonResult({ host: api.host, network });
      } catch (err) {
        return errorResult(err);
      } finally {
        await api.logout().catch(() => {});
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
      const api = resolveApiClient(manager, args, false);
      try {
        const resources = await api.listMedia(args.mediaPath);
        return jsonResult({ host: api.host, path: args.mediaPath ?? "/", resources });
      } catch (err) {
        return errorResult(err);
      } finally {
        await api.logout().catch(() => {});
      }
    }
  );

  server.tool(
    "qsys_manage_media",
    "Create a custom folder or delete a file/folder in the Q-SYS Core's /media storage via Core Manager REST API.",
    {
      ...targetCoreFields,
      action: z.enum(["create_folder", "delete"]).describe("Operation to perform."),
      mediaPath: z.string().describe("Target path (parent folder for create_folder, or full resource path for delete)."),
      folderName: z.string().optional().describe("Name of the new folder (required when action='create_folder')."),
    },
    async (args) => {
      const api = resolveApiClient(manager, args, true);
      try {
        if (args.action === "create_folder") {
          if (!args.folderName) throw new Error("folderName is required when action='create_folder'.");
          const created = await api.createMediaFolder(args.mediaPath, args.folderName);
          return jsonResult({ host: api.host, action: "create_folder", created });
        }
        await api.deleteMedia(args.mediaPath);
        return jsonResult({ host: api.host, action: "delete", deletedPath: args.mediaPath });
      } catch (err) {
        return errorResult(err);
      } finally {
        await api.logout().catch(() => {});
      }
    }
  );

  server.tool(
    "qsys_manage_playlists",
    "List, inspect, create, update, or delete audio playlists on the Q-SYS Core via Core Manager REST API.",
    {
      ...targetCoreFields,
      action: z.enum(["list", "get", "create", "update", "delete"]).describe("Playlist operation."),
      playlistId: z.string().optional().describe("Playlist UUID (required for get, update, delete)."),
      name: z.string().optional().describe("Playlist name (for create or update)."),
      mediaPaths: z.array(z.string()).optional().describe("Array of /media file paths (for create or update)."),
    },
    async (args) => {
      const requireWrite = args.action !== "list" && args.action !== "get";
      const api = resolveApiClient(manager, args, requireWrite);
      try {
        switch (args.action) {
          case "list":
            return jsonResult({ host: api.host, playlists: await api.listPlaylists() });
          case "get":
            if (!args.playlistId) throw new Error("playlistId is required for action='get'.");
            return jsonResult({ host: api.host, playlist: await api.getPlaylist(args.playlistId) });
          case "create":
            if (!args.name) throw new Error("name is required for action='create'.");
            return jsonResult({
              host: api.host,
              created: await api.createPlaylist(args.name, args.mediaPaths ?? []),
            });
          case "update":
            if (!args.playlistId) throw new Error("playlistId is required for action='update'.");
            return jsonResult({
              host: api.host,
              updated: await api.updatePlaylist(args.playlistId, {
                ...(args.name ? { name: args.name } : {}),
                ...(args.mediaPaths ? { media: args.mediaPaths.map((path) => ({ path })) } : {}),
              }),
            });
          case "delete":
            if (!args.playlistId) throw new Error("playlistId is required for action='delete'.");
            await api.deletePlaylist(args.playlistId);
            return jsonResult({ host: api.host, deleted: args.playlistId });
        }
      } catch (err) {
        return errorResult(err);
      } finally {
        await api.logout().catch(() => {});
      }
    }
  );

  // --- QDP Multicast LAN Discovery Tool ---

  server.tool(
    "qsys_discover_lan_devices",
    "Listen on Q-SYS Discovery Protocol (QDP) UDP multicast (224.0.23.175:2467) to discover Q-SYS Cores and peripherals on the LAN. Optionally cross-references discovered devices against Missing components on a connected Core to catch hostname typos, subnet/VLAN mismatches, or powered-off hardware.",
    {
      durationMs: z
        .number()
        .int()
        .min(200)
        .max(15000)
        .default(2500)
        .describe("How long to listen for QDP beacons in milliseconds (default 2500ms; devices beacon ~1/sec)."),
      port: z.number().int().min(1).max(65535).default(2467).describe("QDP UDP port (default 2467)."),
      interfaceAddress: z.string().optional().describe("Optional local NIC IP address to bind multicast membership."),
      reconcileWithCoreId: z
        .string()
        .optional()
        .describe("Optional connected Core ID to cross-reference QDP devices against Missing/Not Present components."),
    },
    async ({ durationMs, port, interfaceAddress, reconcileWithCoreId }) => {
      try {
        const devices = await scanQdpDevices({ durationMs, port, interfaceAddress });

        let reconciliation;
        if (reconcileWithCoreId) {
          const { client } = manager.resolveCore(reconcileWithCoreId);
          const health = await collectSystemHealth(client);
          const missing = health.components
            .filter(
              (c) =>
                c.statusCode === QsysStatusCode.Missing ||
                c.statusCode === QsysStatusCode.NotPresent
            )
            .map((c) => ({ name: c.name, type: c.type }));
          reconciliation = reconcileQdpWithMissingComponents(missing, devices);
        }

        return jsonResult({
          discoveredCount: devices.length,
          devices,
          ...(reconciliation ? { missingComponentReconciliation: reconciliation } : {}),
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}
