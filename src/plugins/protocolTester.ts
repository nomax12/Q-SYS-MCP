import net from "node:net";
import dgram from "node:dgram";
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";

export interface ProtocolTestCommand {
  name: string;
  command?: string;
  httpMethod?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  httpPath?: string;
  httpBody?: string;
  responsePattern?: string;
}

export interface ProtocolTestOptions {
  protocol: "tcp" | "udp" | "http" | "https";
  host: string;
  port: number;
  lineEnding?: "\\r\\n" | "\\r" | "\\n" | "";
  timeoutMs?: number;
  headers?: Record<string, string>;
  commands: ProtocolTestCommand[];
}

export interface ProtocolTestCommandResult {
  name: string;
  sent: string;
  rawResponse: string;
  httpStatus?: number;
  latencyMs: number;
  patternTested?: string;
  patternMatched?: boolean;
  capturedValue?: string;
  error?: string;
}

export interface ProtocolTestReport {
  protocol: string;
  host: string;
  port: number;
  allSucceeded: boolean;
  results: ProtocolTestCommandResult[];
}

function decodeLineEnding(le?: string): string {
  switch (le) {
    case "\\r\\n":
      return "\r\n";
    case "\\r":
      return "\r";
    case "\\n":
      return "\n";
    case "":
      return "";
    default:
      return "\r\n";
  }
}

/**
 * Converts common Lua string.match patterns (e.g. `%*SAPOWR0+(%d)`, `VOL=(%-?%d+)`)
 * into a JavaScript RegExp so we can validate feedback parsing offline/live before Q-SYS deployment.
 */
export function luaPatternToRegExp(luaPattern: string): RegExp {
  let out = "";
  for (let i = 0; i < luaPattern.length; i++) {
    const ch = luaPattern[i]!;
    if (ch === "%" && i + 1 < luaPattern.length) {
      const next = luaPattern[++i]!;
      switch (next) {
        case "d":
          out += "\\d";
          break;
        case "D":
          out += "\\D";
          break;
        case "s":
          out += "\\s";
          break;
        case "S":
          out += "\\S";
          break;
        case "w":
          out += "[A-Za-z0-9]";
          break;
        case "W":
          out += "[^A-Za-z0-9]";
          break;
        case "a":
          out += "[A-Za-z]";
          break;
        case "x":
          out += "[0-9A-Fa-f]";
          break;
        case "%":
          out += "%";
          break;
        default:
          out += `\\${next}`;
      }
    } else if (ch === "-") {
      // In Lua, '-' is non-greedy 0-or-more quantifier when following a token, otherwise literal '-'
      const prev = luaPattern[i - 1];
      if (prev && /[a-zA-Z0-9\])]/.test(prev) && luaPattern[i - 2] !== "%") {
        out += "*?";
      } else {
        out += "-";
      }
    } else if ("\\{}[]|".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(out);
}

function applyLuaPattern(
  response: string,
  pattern?: string
): { patternTested?: string; patternMatched?: boolean; capturedValue?: string } {
  if (!pattern) return {};
  try {
    const regex = luaPatternToRegExp(pattern);
    const match = response.match(regex);
    return {
      patternTested: pattern,
      patternMatched: Boolean(match),
      capturedValue: match ? (match[1] ?? match[0]) : undefined,
    };
  } catch {
    return { patternTested: pattern, patternMatched: false };
  }
}

async function testTcpCommand(
  host: string,
  port: number,
  cmd: ProtocolTestCommand,
  eol: string,
  timeoutMs: number
): Promise<ProtocolTestCommandResult> {
  const start = Date.now();
  const textToSend = cmd.command ?? "";

  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let rx = "";
    let settled = false;

    const finish = (error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      const patternInfo = applyLuaPattern(rx.trim(), cmd.responsePattern);
      resolve({
        name: cmd.name,
        sent: textToSend,
        rawResponse: rx.trim(),
        latencyMs: Date.now() - start,
        ...patternInfo,
        ...(error ? { error } : {}),
      });
    };

    const timer = setTimeout(() => {
      finish(rx.length > 0 ? undefined : `Timed out after ${timeoutMs}ms waiting for TCP response`);
    }, timeoutMs);

    socket.on("error", (err) => finish(`TCP error: ${err.message}`));
    socket.on("connect", () => {
      socket.write(`${textToSend}${eol}`, "utf8");
    });
    socket.on("data", (chunk: Buffer) => {
      rx += chunk.toString("utf8");
      if (rx.includes("\n") || rx.includes("\r")) {
        // Give a tiny window for multi-byte tail, then finish
        setTimeout(() => finish(), 30);
      }
    });
    socket.on("end", () => finish());
  });
}

async function testUdpCommand(
  host: string,
  port: number,
  cmd: ProtocolTestCommand,
  eol: string,
  timeoutMs: number
): Promise<ProtocolTestCommandResult> {
  const start = Date.now();
  const textToSend = cmd.command ?? "";

  return new Promise((resolve) => {
    const socket = dgram.createSocket("udp4");
    let settled = false;

    const finish = (rawResponse: string, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // ignore
      }
      const patternInfo = applyLuaPattern(rawResponse.trim(), cmd.responsePattern);
      resolve({
        name: cmd.name,
        sent: textToSend,
        rawResponse: rawResponse.trim(),
        latencyMs: Date.now() - start,
        ...patternInfo,
        ...(error ? { error } : {}),
      });
    };

    const timer = setTimeout(() => {
      finish("", `Timed out after ${timeoutMs}ms waiting for UDP reply`);
    }, timeoutMs);

    socket.on("error", (err) => finish("", `UDP error: ${err.message}`));
    socket.on("message", (msg) => finish(msg.toString("utf8")));

    const buf = Buffer.from(`${textToSend}${eol}`, "utf8");
    socket.send(buf, port, host, (err) => {
      if (err) finish("", `UDP send error: ${err.message}`);
    });
  });
}

async function testHttpCommand(
  scheme: "http" | "https",
  host: string,
  port: number,
  cmd: ProtocolTestCommand,
  extraHeaders: Record<string, string>,
  timeoutMs: number
): Promise<ProtocolTestCommandResult> {
  const start = Date.now();
  const method = cmd.httpMethod ?? "GET";
  const reqPath = cmd.httpPath ?? "/";
  const body = cmd.httpBody ?? "";

  return new Promise((resolve) => {
    const transport = scheme === "https" ? https : http;
    const headers: Record<string, string> = {
      Accept: "*/*",
      ...extraHeaders,
    };
    if (body.length > 0) {
      headers["Content-Type"] = headers["Content-Type"] ?? "application/json";
      headers["Content-Length"] = String(Buffer.byteLength(body, "utf8"));
    }

    const req = transport.request(
      {
        hostname: host,
        port,
        path: reqPath,
        method,
        headers,
        timeout: timeoutMs,
        ...(scheme === "https" ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8").trim();
          const patternInfo = applyLuaPattern(raw, cmd.responsePattern);
          resolve({
            name: cmd.name,
            sent: `${method} ${reqPath}${body ? ` ${body}` : ""}`,
            rawResponse: raw,
            httpStatus: res.statusCode,
            latencyMs: Date.now() - start,
            ...patternInfo,
            ...(res.statusCode && res.statusCode >= 400
              ? { error: `HTTP ${res.statusCode}` }
              : {}),
          });
        });
      }
    );

    req.on("timeout", () => {
      req.destroy();
      resolve({
        name: cmd.name,
        sent: `${method} ${reqPath}`,
        rawResponse: "",
        latencyMs: Date.now() - start,
        error: `HTTP timed out after ${timeoutMs}ms`,
      });
    });

    req.on("error", (err) => {
      resolve({
        name: cmd.name,
        sent: `${method} ${reqPath}`,
        rawResponse: "",
        latencyMs: Date.now() - start,
        error: `HTTP error: ${err.message}`,
      });
    });

    if (body.length > 0) req.write(body);
    req.end();
  });
}

/**
 * Opens a live TCP, UDP, or HTTP/HTTPS connection to a third-party AV device on the LAN,
 * sends documented commands, and validates Lua responsePatterns against real hardware replies.
 */
export async function testDeviceProtocol(
  options: ProtocolTestOptions
): Promise<ProtocolTestReport> {
  const timeoutMs = Math.max(200, Math.min(options.timeoutMs ?? 3000, 15_000));
  const eol = decodeLineEnding(options.lineEnding);
  const results: ProtocolTestCommandResult[] = [];

  for (const cmd of options.commands) {
    if (options.protocol === "tcp") {
      results.push(await testTcpCommand(options.host, options.port, cmd, eol, timeoutMs));
    } else if (options.protocol === "udp") {
      results.push(await testUdpCommand(options.host, options.port, cmd, eol, timeoutMs));
    } else {
      results.push(
        await testHttpCommand(
          options.protocol,
          options.host,
          options.port,
          cmd,
          options.headers ?? {},
          timeoutMs
        )
      );
    }
  }

  const allSucceeded = results.every(
    (r) => !r.error && (r.patternTested ? r.patternMatched === true : true)
  );

  return {
    protocol: options.protocol,
    host: options.host,
    port: options.port,
    allSucceeded,
    results,
  };
}

/**
 * Fetches device protocol documentation from a local file or HTTP(S) URL and strips HTML
 * into clean text for agent extraction.
 */
export async function fetchDeviceDocs(options: {
  url?: string;
  filePath?: string;
  maxChars?: number;
}): Promise<{ source: string; contentType: string; charCount: number; truncated: boolean; text: string }> {
  const maxChars = Math.max(500, Math.min(options.maxChars ?? 30_000, 100_000));

  if (options.filePath) {
    const resolved = path.resolve(options.filePath);
    const raw = fs.readFileSync(resolved, "utf8");
    const truncated = raw.length > maxChars;
    return {
      source: resolved,
      contentType: "text/plain",
      charCount: raw.length,
      truncated,
      text: truncated ? raw.slice(0, maxChars) : raw,
    };
  }

  if (!options.url) {
    throw new Error("Provide either `url` or `filePath`.");
  }

  const parsedUrl = new URL(options.url);
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol: ${parsedUrl.protocol}`);
  }

  const { contentType, body } = await new Promise<{ contentType: string; body: string }>(
    (resolve, reject) => {
      const transport = parsedUrl.protocol === "https:" ? https : http;
      const req = transport.get(
        parsedUrl,
        {
          timeout: 10_000,
          headers: { "User-Agent": "q-sys-mcp/0.1.0", Accept: "text/html,text/plain,application/json,*/*" },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            if ((res.statusCode ?? 0) >= 400) {
              reject(new Error(`HTTP ${res.statusCode} fetching ${options.url}`));
              return;
            }
            resolve({
              contentType: String(res.headers["content-type"] ?? "text/plain"),
              body: Buffer.concat(chunks).toString("utf8"),
            });
          });
        }
      );
      req.on("timeout", () => req.destroy(new Error(`Timed out fetching ${options.url}`)));
      req.on("error", reject);
    }
  );

  // Clean HTML tags/scripts/styles if HTML response
  let clean = body;
  if (/html/i.test(contentType) || /<html[\s>]/i.test(body)) {
    clean = body
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&")
      .replace(/\s+/g, " ")
      .trim();
  }

  const truncated = clean.length > maxChars;
  return {
    source: options.url,
    contentType,
    charCount: clean.length,
    truncated,
    text: truncated ? clean.slice(0, maxChars) : clean,
  };
}
