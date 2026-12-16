import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CoreManager } from "./qrc/manager.js";
import { registerCoreTools } from "./tools/coreTools.js";
import { registerPluginToolsAndResources } from "./tools/pluginTools.js";
import { registerManagementAndDiscoveryTools } from "./tools/managementTools.js";
import { registerSetupTools } from "./tools/setupTools.js";
import { registerUiDiscoveryToolsAndResources } from "./tools/uiDiscoveryTools.js";
import { registerEcosystemTools } from "./tools/ecosystemTools.js";
import { RoomRegistry } from "./rooms/roomRegistry.js";
import { AlertWebhookManager } from "./alerts/webhookMonitor.js";

export const SERVER_NAME = "q-sys-mcp";
export const SERVER_VERSION = "0.1.0";

/**
 * Creates a configured McpServer instance wired to the provided CoreManager.
 */
export function createQsysMcpServer(manager: CoreManager): McpServer {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  const rooms = new RoomRegistry();
  rooms.loadFromEnvironment();
  const alerts = new AlertWebhookManager();

  registerCoreTools(server, manager);
  registerManagementAndDiscoveryTools(server, manager);
  registerPluginToolsAndResources(server, manager);
  registerSetupTools(server, manager);
  registerUiDiscoveryToolsAndResources(server, manager);
  registerEcosystemTools(server, manager, rooms, alerts);

  return server;
}
