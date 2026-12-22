#!/usr/bin/env node
import http from "node:http";
import crypto from "node:crypto";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CoreManager, defaultAuditLogPath } from "./qrc/manager.js";
import { RoomRegistry } from "./rooms/roomRegistry.js";
import { AlertWebhookManager } from "./alerts/webhookMonitor.js";
import {
  createQsysMcpServer,
  type QsysMcpServerOptions,
  SERVER_NAME,
  SERVER_VERSION,
} from "./server.js";

interface CliOptions {
  http: boolean;
  host: string;
  port: number;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    http: process.env.MCP_TRANSPORT === "http",
    host: process.env.MCP_HTTP_HOST ?? "127.0.0.1",
    port: process.env.MCP_HTTP_PORT ? Number(process.env.MCP_HTTP_PORT) : 3171,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--http") {
      opts.http = true;
    } else if (arg === "--host" && argv[i + 1]) {
      opts.host = argv[++i]!;
    } else if (arg === "--port" && argv[i + 1]) {
      opts.port = Number(argv[++i]!);
    }
  }
  return opts;
}

async function startStdio(manager: CoreManager, serverOpts: QsysMcpServerOptions): Promise<void> {
  const server = createQsysMcpServer(manager, serverOpts);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[${SERVER_NAME}] v${SERVER_VERSION} running on stdio`);
}

async function startHttp(
  manager: CoreManager,
  serverOpts: QsysMcpServerOptions,
  host: string,
  port: number
): Promise<void> {
  const sessions = new Map<string, StreamableHTTPServerTransport>();

  const httpServer = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    // Health endpoint for LAN / Docker monitoring
    if (url.pathname === "/health" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          status: "ok",
          server: SERVER_NAME,
          version: SERVER_VERSION,
          cores: manager.listCores(),
        })
      );
      return;
    }

    if (url.pathname !== "/mcp") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not Found. Use /mcp or /health." }));
      return;
    }

    const sessionId = req.headers["mcp-session-id"] as string | undefined;

    try {
      if (sessionId && sessions.has(sessionId)) {
        const transport = sessions.get(sessionId)!;
        await transport.handleRequest(req, res);
        return;
      }

      if (req.method === "POST" && !sessionId) {
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          onsessioninitialized: (id) => {
            sessions.set(id, transport);
          },
        });
        transport.onclose = () => {
          if (transport.sessionId) {
            sessions.delete(transport.sessionId);
          }
        };

        const server = createQsysMcpServer(manager, serverOpts);
        await server.connect(transport);
        await transport.handleRequest(req, res);
        return;
      }

      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32000, message: "Bad Request: Missing or unknown mcp-session-id." },
          id: null,
        })
      );
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32603, message: (err as Error).message },
            id: null,
          })
        );
      }
    }
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(port, host, () => resolve());
  });
  console.error(
    `[${SERVER_NAME}] v${SERVER_VERSION} Streamable HTTP listening on http://${host}:${port}/mcp`
  );

  const shutdown = async () => {
    httpServer.close();
    await manager.disconnect();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const explicitAuditPath = process.env.QSYS_AUDIT_LOG_PATH?.trim();
  const manager = new CoreManager({
    auditLogPath: explicitAuditPath || defaultAuditLogPath(),
    auditLogFallbackToMemory: !explicitAuditPath,
    defaultCaller: process.env.QSYS_CALLER_ID || undefined,
  });
  const rooms = new RoomRegistry();
  rooms.loadFromEnvironment();
  const alerts = new AlertWebhookManager();
  alerts.bindManager(manager);

  try {
    for (const { coreId, error } of await manager.loadFromEnvironment()) {
      console.error(`[${SERVER_NAME}] Warning: could not connect to Core "${coreId}": ${error}`);
    }
  } catch (err) {
    console.error(`[${SERVER_NAME}] Warning: could not load the Core configuration: ${(err as Error).message}`);
  }

  const serverOpts: QsysMcpServerOptions = { rooms, alerts };
  if (opts.http) {
    await startHttp(manager, serverOpts, opts.host, opts.port);
  } else {
    await startStdio(manager, serverOpts);
  }
}

main().catch((err) => {
  console.error(`[${SERVER_NAME}] Fatal error:`, err);
  process.exit(1);
});
