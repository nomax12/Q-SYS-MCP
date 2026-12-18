import net from "node:net";
import dgram from "node:dgram";
import http from "node:http";
import https from "node:https";
import dns from "node:dns";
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
  reuseConnection?: boolean;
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

const MAX_TEST_RESPONSE_BYTES = 64 * 1024;
const MAX_DOC_REDIRECTS = 5;
const ALLOWED_DOC_EXTENSIONS = new Set([
  ".md",
  ".txt",
  ".json",
  ".html",
  ".htm",
  ".csv",
  ".xml",
  ".yaml",
  ".yml",
]);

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

const LUA_CLASS_INNERS: Record<string, string> = {
  a: "A-Za-z",
  c: "\\x00-\\x1f\\x7f",
  d: "0-9",
  g: "\\x21-\\x7e",
  l: "a-z",
  p: "\\x21-\\x2f\\x3a-\\x40\\x5b-\\x60\\x7b-\\x7e",
  s: "\\s",
  u: "A-Z",
  w: "A-Za-z0-9",
  x: "0-9A-Fa-f",
  z: "\\x00",
};

function escapeRegexLiteral(ch: string): string {
  if (ch === "\r") return "\\r";
  if (ch === "\n") return "\\n";
  if ("\\^$.*+?()[]{}|-".includes(ch)) return `\\${ch}`;
  return ch;
}

/**
 * Converts Lua string.match patterns (e.g. `%*SAPOWR0+(%d)`, `([0-9A-F]+)`, `(.-)`, `(%u+)-(%l+)`)
 * into a JavaScript RegExp so we can validate feedback parsing offline/live before Q-SYS deployment.
 */
export function luaPatternToRegExp(luaPattern: string): RegExp {
  let out = "";
  let inCharClass = false;
  let charClassStart = false;
  let canQuantify = false;

  for (let i = 0; i < luaPattern.length; i++) {
    const ch = luaPattern[i]!;

    if (inCharClass) {
      if (ch === "]" && !charClassStart) {
        out += "]";
        inCharClass = false;
        canQuantify = true;
        continue;
      }

      if (ch === "%" && i + 1 < luaPattern.length) {
        const next = luaPattern[++i]!;
        const lower = next.toLowerCase();
        if (next === lower && LUA_CLASS_INNERS[lower]) {
          out += LUA_CLASS_INNERS[lower]!;
        } else if (next !== lower && LUA_CLASS_INNERS[lower]) {
          throw new Error(
            `Negated Lua character class "%${next}" inside [...] is not supported; use "[^...]" or an outside class instead.`
          );
        } else if (next === "%") {
          out += "%";
        } else if (next === "-" || next === "]" || next === "[" || next === "^" || next === "\\") {
          out += `\\${next}`;
        } else if (/[A-Za-z]/.test(next)) {
          out += next;
        } else {
          out += escapeRegexLiteral(next);
        }
        charClassStart = false;
        continue;
      }

      charClassStart = false;
      if (ch === "\\") {
        out += "\\\\";
      } else if (ch === "[") {
        out += "\\[";
      } else if (ch === "]") {
        out += "\\]";
      } else if (ch === "^") {
        out += "\\^";
      } else if (ch === "\r") {
        out += "\\r";
      } else if (ch === "\n") {
        out += "\\n";
      } else {
        // Keep '-' unescaped inside [...] so ranges like 0-9, A-Z work naturally
        out += ch;
      }
      continue;
    }

    if (ch === "[") {
      inCharClass = true;
      out += "[";
      if (i + 1 < luaPattern.length && luaPattern[i + 1] === "^") {
        out += "^";
        i += 1;
      }
      charClassStart = true;
      canQuantify = false;
      continue;
    }

    if (ch === "%" && i + 1 < luaPattern.length) {
      const next = luaPattern[++i]!;
      const lower = next.toLowerCase();
      if (next === "d") {
        out += "\\d";
      } else if (next === "D") {
        out += "\\D";
      } else if (next === "s") {
        out += "\\s";
      } else if (next === "S") {
        out += "\\S";
      } else if (LUA_CLASS_INNERS[lower]) {
        const inner = LUA_CLASS_INNERS[lower]!;
        out += next === lower ? `[${inner}]` : `[^${inner}]`;
      } else if (next >= "1" && next <= "9") {
        out += `\\${next}`;
      } else if (next === "%") {
        out += "%";
      } else if (/[A-Za-z]/.test(next)) {
        out += next;
      } else {
        out += escapeRegexLiteral(next);
      }
      canQuantify = true;
      continue;
    }

    if (ch === "-") {
      if (canQuantify) {
        out += "*?";
        canQuantify = false;
      } else {
        out += "-";
        canQuantify = true;
      }
      continue;
    }

    if (ch === "*" || ch === "+" || ch === "?") {
      out += ch;
      canQuantify = false;
      continue;
    }

    if (ch === "^") {
      out += i === 0 ? "^" : "\\^";
      canQuantify = false;
      continue;
    }

    if (ch === "$") {
      out += i === luaPattern.length - 1 ? "$" : "\\$";
      canQuantify = false;
      continue;
    }

    if (ch === "(") {
      out += "(";
      canQuantify = false;
      continue;
    }

    if (ch === ")") {
      out += ")";
      canQuantify = false;
      continue;
    }

    if (ch === ".") {
      out += ".";
      canQuantify = true;
      continue;
    }

    if ("\\{}|".includes(ch)) {
      out += `\\${ch}`;
      canQuantify = true;
      continue;
    }

    if (ch === "\r") {
      out += "\\r";
      canQuantify = true;
      continue;
    }

    if (ch === "\n") {
      out += "\\n";
      canQuantify = true;
      continue;
    }

    out += ch;
    canQuantify = true;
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
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let tailTimer: NodeJS.Timeout | null = null;

    const finish = (error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (tailTimer) clearTimeout(tailTimer);
      socket.destroy();
      const rawResponse = Buffer.concat(chunks).toString("utf8").trim();
      const patternInfo = applyLuaPattern(rawResponse, cmd.responsePattern);
      resolve({
        name: cmd.name,
        sent: textToSend,
        rawResponse,
        latencyMs: Date.now() - start,
        ...patternInfo,
        ...(error ? { error } : {}),
      });
    };

    const timer = setTimeout(() => {
      finish(
        totalBytes > 0 ? undefined : `Timed out after ${timeoutMs}ms waiting for TCP response`
      );
    }, timeoutMs);

    socket.on("error", (err) => finish(`TCP error: ${err.message}`));
    socket.on("connect", () => {
      socket.write(`${textToSend}${eol}`, "utf8");
    });
    socket.on("data", (chunk: Buffer) => {
      const remaining = MAX_TEST_RESPONSE_BYTES - totalBytes;
      if (chunk.length >= remaining) {
        if (remaining > 0) {
          chunks.push(chunk.subarray(0, remaining));
          totalBytes += remaining;
        }
        finish();
        return;
      }
      chunks.push(chunk);
      totalBytes += chunk.length;
      if (chunk.includes(0x0a) || chunk.includes(0x0d)) {
        // Give a tiny window for multi-byte tail, then finish
        if (!tailTimer) {
          tailTimer = setTimeout(() => finish(), 30);
        }
      }
    });
    socket.on("end", () => finish());
  });
}

async function testTcpSession(
  host: string,
  port: number,
  commands: ProtocolTestCommand[],
  eol: string,
  timeoutMs: number
): Promise<ProtocolTestCommandResult[]> {
  const socket = net.createConnection({ host, port });

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out after ${timeoutMs}ms connecting to TCP ${host}:${port}`));
      }, timeoutMs);
      socket.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      socket.once("connect", () => {
        clearTimeout(timer);
        resolve();
      });
    });

    const results: ProtocolTestCommandResult[] = [];
    for (const cmd of commands) {
      const start = Date.now();
      const textToSend = cmd.command ?? "";
      const res = await new Promise<ProtocolTestCommandResult>((resolve) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let settled = false;
        let tailTimer: NodeJS.Timeout | null = null;

        const cleanup = () => {
          clearTimeout(timer);
          if (tailTimer) clearTimeout(tailTimer);
          socket.off("data", onData);
          socket.off("error", onError);
          socket.off("end", onEnd);
        };

        const finish = (error?: string) => {
          if (settled) return;
          settled = true;
          cleanup();
          const rawResponse = Buffer.concat(chunks).toString("utf8").trim();
          const patternInfo = applyLuaPattern(rawResponse, cmd.responsePattern);
          resolve({
            name: cmd.name,
            sent: textToSend,
            rawResponse,
            latencyMs: Date.now() - start,
            ...patternInfo,
            ...(error ? { error } : {}),
          });
        };

        const timer = setTimeout(() => {
          finish(
            totalBytes > 0 ? undefined : `Timed out after ${timeoutMs}ms waiting for TCP response`
          );
        }, timeoutMs);

        const onError = (err: Error) => finish(`TCP error: ${err.message}`);
        const onEnd = () => finish();
        const onData = (chunk: Buffer) => {
          const remaining = MAX_TEST_RESPONSE_BYTES - totalBytes;
          if (chunk.length >= remaining) {
            if (remaining > 0) {
              chunks.push(chunk.subarray(0, remaining));
              totalBytes += remaining;
            }
            finish();
            return;
          }
          chunks.push(chunk);
          totalBytes += chunk.length;
          if ((chunk.includes(0x0a) || chunk.includes(0x0d)) && !tailTimer) {
            tailTimer = setTimeout(() => finish(), 30);
          }
        };

        socket.on("data", onData);
        socket.once("error", onError);
        socket.once("end", onEnd);
        socket.write(`${textToSend}${eol}`, "utf8");
      });
      results.push(res);
    }
    return results;
  } catch (err) {
    const message = `TCP error: ${(err as Error).message}`;
    return commands.map((cmd) => ({
      name: cmd.name,
      sent: cmd.command ?? "",
      rawResponse: "",
      latencyMs: 0,
      error: message,
    }));
  } finally {
    socket.destroy();
  }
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

    let settled = false;
    const done = (result: ProtocolTestCommandResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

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
        let totalBytes = 0;

        res.on("error", (err) => {
          done({
            name: cmd.name,
            sent: `${method} ${reqPath}${body ? ` ${body}` : ""}`,
            rawResponse: Buffer.concat(chunks).toString("utf8").trim(),
            httpStatus: res.statusCode,
            latencyMs: Date.now() - start,
            error: `HTTP stream error: ${err.message}`,
          });
        });

        res.on("aborted", () => {
          done({
            name: cmd.name,
            sent: `${method} ${reqPath}${body ? ` ${body}` : ""}`,
            rawResponse: Buffer.concat(chunks).toString("utf8").trim(),
            httpStatus: res.statusCode,
            latencyMs: Date.now() - start,
            error: "HTTP response aborted mid-stream",
          });
        });

        res.on("data", (c: Buffer) => {
          const remaining = MAX_TEST_RESPONSE_BYTES - totalBytes;
          if (c.length >= remaining) {
            if (remaining > 0) {
              chunks.push(c.subarray(0, remaining));
              totalBytes += remaining;
            }
            const raw = Buffer.concat(chunks).toString("utf8").trim();
            const patternInfo = applyLuaPattern(raw, cmd.responsePattern);
            done({
              name: cmd.name,
              sent: `${method} ${reqPath}${body ? ` ${body}` : ""}`,
              rawResponse: raw,
              httpStatus: res.statusCode,
              latencyMs: Date.now() - start,
              ...patternInfo,
              error: `HTTP response exceeded max ${MAX_TEST_RESPONSE_BYTES} bytes`,
            });
            res.destroy();
            req.destroy();
            return;
          }
          chunks.push(c);
          totalBytes += c.length;
        });

        res.on("end", () => {
          if (res.complete === false) {
            done({
              name: cmd.name,
              sent: `${method} ${reqPath}${body ? ` ${body}` : ""}`,
              rawResponse: Buffer.concat(chunks).toString("utf8").trim(),
              httpStatus: res.statusCode,
              latencyMs: Date.now() - start,
              error: "HTTP response ended prematurely",
            });
            return;
          }
          const raw = Buffer.concat(chunks).toString("utf8").trim();
          const patternInfo = applyLuaPattern(raw, cmd.responsePattern);
          done({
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
      done({
        name: cmd.name,
        sent: `${method} ${reqPath}`,
        rawResponse: "",
        latencyMs: Date.now() - start,
        error: `HTTP timed out after ${timeoutMs}ms`,
      });
    });

    req.on("error", (err) => {
      done({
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
  let results: ProtocolTestCommandResult[] = [];

  if (options.protocol === "tcp" && options.reuseConnection) {
    results = await testTcpSession(options.host, options.port, options.commands, eol, timeoutMs);
  } else {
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

function classifyIpAddress(ip: string): "always_block" | "private" | "public" {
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

async function assertSafeDocUrl(
  parsedUrl: URL,
  allowPrivateHosts = false
): Promise<{ address: string; family: 4 | 6 }> {
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol: ${parsedUrl.protocol}`);
  }

  const hostname = parsedUrl.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!hostname) {
    throw new Error(`Invalid URL hostname in "${parsedUrl.toString()}".`);
  }

  if (hostname === "metadata.google.internal" || hostname.endsWith(".metadata.google.internal")) {
    throw new Error(`SSRF guard: blocked access to cloud metadata host "${hostname}".`);
  }

  const allowPrivate =
    allowPrivateHosts || process.env.QSYS_ALLOW_PRIVATE_DOC_URLS === "true";

  if (!allowPrivate && (hostname === "localhost" || hostname.endsWith(".localhost"))) {
    throw new Error(
      `SSRF guard: blocked private/loopback documentation host "${hostname}" (set QSYS_ALLOW_PRIVATE_DOC_URLS=true to override).`
    );
  }

  const checkIp = (addr: string) => {
    const cls = classifyIpAddress(addr);
    if (cls === "always_block") {
      throw new Error(`SSRF guard: blocked link-local/metadata/unspecified address "${addr}".`);
    }
    if (cls === "private" && !allowPrivate) {
      throw new Error(
        `SSRF guard: blocked private/loopback address "${addr}" (set QSYS_ALLOW_PRIVATE_DOC_URLS=true to override).`
      );
    }
  };

  const ipVersion = net.isIP(hostname);
  if (ipVersion !== 0) {
    checkIp(hostname);
    return { address: hostname, family: ipVersion === 6 ? 6 : 4 };
  }

  const resolved = await dns.promises.lookup(hostname, { all: true });
  if (resolved.length === 0) {
    throw new Error(`DNS lookup returned no addresses for "${hostname}".`);
  }
  for (const entry of resolved) {
    checkIp(entry.address);
  }
  return {
    address: resolved[0]!.address,
    family: resolved[0]!.family === 6 ? 6 : 4,
  };
}

/**
 * Fetches device protocol documentation from a sandboxed local file or HTTP(S) URL and strips HTML
 * into clean text for agent extraction.
 */
export async function fetchDeviceDocs(options: {
  url?: string;
  filePath?: string;
  maxChars?: number;
  allowPrivateHosts?: boolean;
}): Promise<{ source: string; contentType: string; charCount: number; truncated: boolean; text: string }> {
  const maxChars = Math.max(500, Math.min(options.maxChars ?? 30_000, 100_000));
  const maxBytes = maxChars * 4;

  if (options.filePath) {
    const baseDocsDir = path.resolve(
      process.env.QSYS_DOCS_DIR ?? path.join(process.cwd(), "docs")
    );
    const resolved = path.resolve(baseDocsDir, options.filePath);
    if (!resolved.startsWith(baseDocsDir + path.sep)) {
      throw new Error(
        `Access denied: doc filePath "${options.filePath}" must reside inside docs directory "${baseDocsDir}".`
      );
    }

    const ext = path.extname(resolved).toLowerCase();
    if (!ALLOWED_DOC_EXTENSIONS.has(ext)) {
      throw new Error(
        `Unsupported documentation file extension "${ext || "(none)"}". Allowed: ${[...ALLOWED_DOC_EXTENSIONS].join(", ")}.`
      );
    }

    if (!fs.existsSync(baseDocsDir)) {
      throw new Error(`Docs directory does not exist: "${baseDocsDir}".`);
    }
    const realBase = fs.realpathSync(baseDocsDir);
    const realFile = fs.realpathSync(resolved);
    if (!realFile.startsWith(realBase + path.sep)) {
      throw new Error(
        `Access denied: symlink resolves outside docs directory "${realBase}".`
      );
    }

    const stat = fs.statSync(realFile);
    const bytesToRead = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(bytesToRead);
    const fd = fs.openSync(realFile, "r");
    try {
      let offset = 0;
      while (offset < bytesToRead) {
        const read = fs.readSync(fd, buf, offset, bytesToRead - offset, offset);
        if (read === 0) break;
        offset += read;
      }
      const raw = buf.subarray(0, offset).toString("utf8");
      const truncatedByBytes = stat.size > maxBytes;
      const truncated = truncatedByBytes || raw.length > maxChars;
      return {
        source: realFile,
        contentType: "text/plain",
        charCount: raw.length,
        truncated,
        text: raw.length > maxChars ? raw.slice(0, maxChars) : raw,
      };
    } finally {
      fs.closeSync(fd);
    }
  }

  if (!options.url) {
    throw new Error("Provide either `url` or `filePath`.");
  }

  let currentUrl = new URL(options.url);
  let redirectsFollowed = 0;
  let fetched: { contentType: string; body: string; streamTruncated: boolean } | undefined;

  while (true) {
    const pinned = await assertSafeDocUrl(currentUrl, options.allowPrivateHosts);

    const stepResult = await new Promise<
      | { redirectTo: URL }
      | { contentType: string; body: string; streamTruncated: boolean }
    >((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };

      const transport = currentUrl.protocol === "https:" ? https : http;
      const pinnedLookup: http.RequestOptions["lookup"] = ((
        _hostname: string,
        lookupOpts: unknown,
        cb: (...args: unknown[]) => void
      ) => {
        const callback = typeof lookupOpts === "function" ? (lookupOpts as (...args: unknown[]) => void) : cb;
        const wantsAll =
          typeof lookupOpts === "object" &&
          lookupOpts !== null &&
          (lookupOpts as { all?: boolean }).all === true;
        if (wantsAll) {
          callback(null, [{ address: pinned.address, family: pinned.family }]);
        } else {
          callback(null, pinned.address, pinned.family);
        }
      }) as http.RequestOptions["lookup"];

      const req = transport.get(
        currentUrl,
        {
          timeout: 10_000,
          lookup: pinnedLookup,
          headers: {
            "User-Agent": "q-sys-mcp/0.1.0",
            Accept: "text/html,text/plain,application/json,*/*",
          },
        },
        (res) => {
          const status = res.statusCode ?? 0;
          const location = res.headers.location;
          if ([301, 302, 303, 307, 308].includes(status) && location) {
            res.resume();
            try {
              const nextUrl = new URL(location, currentUrl);
              done(() => resolve({ redirectTo: nextUrl }));
            } catch (err) {
              done(() =>
                reject(
                  new Error(`Invalid redirect location "${location}": ${(err as Error).message}`)
                )
              );
            }
            return;
          }

          if (status >= 400) {
            res.resume();
            done(() => reject(new Error(`HTTP ${status} fetching ${currentUrl.toString()}`)));
            return;
          }

          const chunks: Buffer[] = [];
          let totalBytes = 0;

          res.on("error", (err) => {
            done(() =>
              reject(
                new Error(
                  `Response stream error fetching ${currentUrl.toString()}: ${err.message}`
                )
              )
            );
          });

          res.on("aborted", () => {
            done(() =>
              reject(new Error(`Response aborted mid-stream fetching ${currentUrl.toString()}`))
            );
          });

          res.on("data", (c: Buffer) => {
            const remaining = maxBytes - totalBytes;
            if (c.length >= remaining) {
              if (remaining > 0) {
                chunks.push(c.subarray(0, remaining));
                totalBytes += remaining;
              }
              const contentType = String(res.headers["content-type"] ?? "text/plain");
              const body = Buffer.concat(chunks).toString("utf8");
              done(() => resolve({ contentType, body, streamTruncated: true }));
              res.destroy();
              req.destroy();
              return;
            }
            chunks.push(c);
            totalBytes += c.length;
          });

          res.on("end", () => {
            if (res.complete === false) {
              done(() =>
                reject(
                  new Error(`Response ended prematurely fetching ${currentUrl.toString()}`)
                )
              );
              return;
            }
            done(() =>
              resolve({
                contentType: String(res.headers["content-type"] ?? "text/plain"),
                body: Buffer.concat(chunks).toString("utf8"),
                streamTruncated: false,
              })
            );
          });
        }
      );

      req.on("timeout", () => {
        req.destroy();
        done(() => reject(new Error(`Timed out fetching ${currentUrl.toString()}`)));
      });
      req.on("error", (err) => {
        done(() => reject(err));
      });
    });

    if ("redirectTo" in stepResult) {
      if (redirectsFollowed >= MAX_DOC_REDIRECTS) {
        throw new Error(`Exceeded maximum of ${MAX_DOC_REDIRECTS} HTTP redirects.`);
      }
      redirectsFollowed += 1;
      currentUrl = stepResult.redirectTo;
      continue;
    }

    fetched = stepResult;
    break;
  }

  // Clean HTML tags/scripts/styles if HTML response
  let clean = fetched.body;
  if (/html/i.test(fetched.contentType) || /<html[\s>]/i.test(fetched.body)) {
    clean = fetched.body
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

  const truncated = fetched.streamTruncated || clean.length > maxChars;
  return {
    source: currentUrl.toString(),
    contentType: fetched.contentType,
    charCount: clean.length,
    truncated,
    text: clean.length > maxChars ? clean.slice(0, maxChars) : clean,
  };
}
