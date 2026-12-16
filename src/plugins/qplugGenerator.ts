import crypto from "node:crypto";

export type QplugProtocol = "tcp" | "udp" | "http" | "serial";

export interface QplugControlSpec {
  name: string;
  label?: string;
  controlType: "Button" | "Knob" | "Text" | "Indicator";
  buttonType?: "Toggle" | "Trigger" | "Momentary";
  controlUnit?: "dB" | "Percent" | "Integer" | "Float" | "Hz";
  min?: number;
  max?: number;
  /** Command sent when button turns ON or Trigger fires (TCP/UDP/Serial). */
  commandOn?: string;
  /** Command sent when Toggle button turns OFF (TCP/UDP/Serial). */
  commandOff?: string;
  /** Command template for Knobs/Text using {{value}} placeholder (TCP/UDP/Serial). */
  commandTemplate?: string;
  /** HTTP method when protocol === "http". */
  httpMethod?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** HTTP path (e.g. "/api/power") when protocol === "http". */
  httpPath?: string;
  /** HTTP JSON/text body template using {{value}} placeholder. */
  httpBodyTemplate?: string;
  /** Optional polling command to query current state. */
  pollCommand?: string;
  /** Optional Lua pattern to match feedback from the device (first capture updates control). */
  responsePattern?: string;
}

export interface QplugSpec {
  manufacturer: string;
  model: string;
  pluginName?: string;
  version?: string;
  author?: string;
  description?: string;
  pluginId?: string;
  protocol: QplugProtocol;
  defaultHost?: string;
  defaultPort?: number;
  lineEnding?: "\\r\\n" | "\\r" | "\\n" | "";
  pollIntervalSec?: number;
  baudRate?: number;
  httpScheme?: "http" | "https";
  httpAuthType?: "none" | "bearer" | "basic" | "api_key_header";
  httpApiKeyHeader?: string;
  controls: QplugControlSpec[];
}

export interface QplugValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  summary: {
    pluginName?: string;
    version?: string;
    id?: string;
    estimatedControls: number;
    lineCount: number;
  };
}

function luaEscape(str: string): string {
  return str
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
}

function luaLineEnding(le: QplugSpec["lineEnding"]): string {
  switch (le) {
    case "\\r\\n":
      return "\\r\\n";
    case "\\r":
      return "\\r";
    case "\\n":
      return "\\n";
    case "":
      return "";
    default:
      return "\\r\\n";
  }
}

function sanitizeControlName(name: string): string {
  return name.replace(/[^A-Za-z0-9_.-]/g, "_");
}

/**
 * Generates a complete, Q-SYS Designer-compliant .qplug Lua plugin file from a structured device spec.
 */
export function generateQplug(spec: QplugSpec): {
  filename: string;
  pluginId: string;
  source: string;
} {
  const pluginId = spec.pluginId ?? crypto.randomUUID();
  const version = spec.version ?? "1.0.0.0";
  const author = spec.author ?? "Q-SYS MCP Generator";
  const displayName = spec.pluginName ?? `${spec.manufacturer}~${spec.model}`;
  const description =
    spec.description ??
    `Auto-generated Q-SYS ${spec.protocol.toUpperCase()} control plugin for ${spec.manufacturer} ${spec.model}.`;
  const defaultPort =
    spec.defaultPort ?? (spec.protocol === "http" ? (spec.httpScheme === "https" ? 443 : 80) : 23);
  const pollInterval = spec.pollIntervalSec ?? 10;
  const lineEnding = luaLineEnding(spec.lineEnding);
  const baudRate = spec.baudRate ?? 9600;
  const filename = `${spec.manufacturer}_${spec.model}`
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "") + ".qplug";

  const controls = spec.controls.map((c) => ({
    ...c,
    safeName: sanitizeControlName(c.name),
    label: c.label ?? c.name,
  }));

  // --- Properties ---
  const propLines: string[] = [];
  if (spec.protocol === "tcp" || spec.protocol === "udp" || spec.protocol === "http") {
    propLines.push(
      `  table.insert(props, { Name = "IP Address", Type = "string", Value = "${luaEscape(spec.defaultHost ?? "192.168.1.100")}" })`
    );
    propLines.push(
      `  table.insert(props, { Name = "Port", Type = "integer", Min = 1, Max = 65535, Value = ${defaultPort} })`
    );
  }
  if (spec.protocol === "http") {
    propLines.push(
      `  table.insert(props, { Name = "Use HTTPS", Type = "boolean", Value = ${spec.httpScheme === "https" ? "true" : "false"} })`
    );
    if (spec.httpAuthType && spec.httpAuthType !== "none") {
      if (spec.httpAuthType === "basic") {
        propLines.push(`  table.insert(props, { Name = "Username", Type = "string", Value = "" })`);
        propLines.push(`  table.insert(props, { Name = "Password", Type = "string", Value = "" })`);
      } else {
        propLines.push(`  table.insert(props, { Name = "API Token", Type = "string", Value = "" })`);
      }
    }
  }
  if (spec.protocol === "serial") {
    propLines.push(
      `  table.insert(props, { Name = "Baud Rate", Type = "enum", Choices = { "9600", "19200", "38400", "57600", "115200" }, Value = "${baudRate}" })`
    );
  }
  propLines.push(
    `  table.insert(props, { Name = "Poll Interval", Type = "integer", Min = 1, Max = 300, Value = ${pollInterval} })`
  );
  propLines.push(
    `  table.insert(props, { Name = "Debug Print", Type = "enum", Choices = { "None", "Tx/Rx", "Function Calls", "All" }, Value = "None" })`
  );

  // --- Controls ---
  const controlDefLines: string[] = [
    `  table.insert(ctrls, { Name = "Status", ControlType = "Indicator", IndicatorType = "Status", PinStyle = "Output", UserPin = true, Count = 1 })`,
    `  table.insert(ctrls, { Name = "Reconnect", ControlType = "Button", ButtonType = "Trigger", PinStyle = "Input", UserPin = true, Count = 1 })`,
  ];

  for (const c of controls) {
    if (c.controlType === "Button") {
      controlDefLines.push(
        `  table.insert(ctrls, { Name = "${luaEscape(c.safeName)}", ControlType = "Button", ButtonType = "${c.buttonType ?? "Toggle"}", PinStyle = "Both", UserPin = true, Count = 1 })`
      );
    } else if (c.controlType === "Knob") {
      controlDefLines.push(
        `  table.insert(ctrls, { Name = "${luaEscape(c.safeName)}", ControlType = "Knob", ControlUnit = "${c.controlUnit ?? "Percent"}", Min = ${c.min ?? 0}, Max = ${c.max ?? 100}, PinStyle = "Both", UserPin = true, Count = 1 })`
      );
    } else if (c.controlType === "Indicator") {
      controlDefLines.push(
        `  table.insert(ctrls, { Name = "${luaEscape(c.safeName)}", ControlType = "Indicator", IndicatorType = "Led", PinStyle = "Output", UserPin = true, Count = 1 })`
      );
    } else {
      controlDefLines.push(
        `  table.insert(ctrls, { Name = "${luaEscape(c.safeName)}", ControlType = "Text", PinStyle = "Both", UserPin = true, Count = 1 })`
      );
    }
  }

  // --- Layout ---
  const layoutLines: string[] = [
    `  layout["Status"] = { PrettyName = "Connection~Status", Position = { 16, 56 }, Size = { 260, 32 } }`,
    `  layout["Reconnect"] = { PrettyName = "Connection~Reconnect", Legend = "Reconnect", Style = "Button", Position = { 286, 56 }, Size = { 96, 32 } }`,
  ];
  const graphicLines: string[] = [
    `  table.insert(graphics, { Type = "Header", Text = "${luaEscape(spec.manufacturer)} ${luaEscape(spec.model)}", Position = { 8, 8 }, Size = { 384, 36 }, FontSize = 16, HTextAlign = "Center" })`,
  ];

  let rowY = 104;
  for (const c of controls) {
    graphicLines.push(
      `  table.insert(graphics, { Type = "Label", Text = "${luaEscape(c.label)}", Position = { 16, ${rowY} }, Size = { 160, 28 }, HTextAlign = "Left", FontSize = 12 })`
    );
    const style =
      c.controlType === "Button"
        ? `Style = "Button", Legend = "${luaEscape(c.label)}"`
        : c.controlType === "Knob"
          ? `Style = "Fader"`
          : c.controlType === "Indicator"
            ? `Style = "Led"`
            : `Style = "Text"`;
    layoutLines.push(
      `  layout["${luaEscape(c.safeName)}"] = { PrettyName = "Controls~${luaEscape(c.label)}", ${style}, Position = { 184, ${rowY} }, Size = { 198, 28 } }`
    );
    rowY += 36;
  }

  // --- Runtime Transport & Handlers ---
  const runtimeTransport = buildRuntimeTransport(spec, lineEnding);
  const pollCommands = controls
    .filter((c) => c.pollCommand)
    .map((c) => `    SendCommand("${luaEscape(c.pollCommand!)}")`);

  const feedbackBlocks = controls
    .filter((c) => c.responsePattern)
    .map((c) => {
      if (c.controlType === "Button" || c.controlType === "Indicator") {
        return [
          `  local m_${c.safeName.replace(/[^A-Za-z0-9_]/g, "_")} = string.match(data, "${luaEscape(c.responsePattern!)}")`,
          `  if m_${c.safeName.replace(/[^A-Za-z0-9_]/g, "_")} ~= nil then`,
          `    local v = string.lower(tostring(m_${c.safeName.replace(/[^A-Za-z0-9_]/g, "_")}))`,
          `    Controls["${luaEscape(c.safeName)}"].Boolean = (v == "1" or v == "on" or v == "true")`,
          `  end`,
        ].join("\n");
      }
      if (c.controlType === "Knob") {
        return [
          `  local m_${c.safeName.replace(/[^A-Za-z0-9_]/g, "_")} = string.match(data, "${luaEscape(c.responsePattern!)}")`,
          `  if m_${c.safeName.replace(/[^A-Za-z0-9_]/g, "_")} ~= nil and tonumber(m_${c.safeName.replace(/[^A-Za-z0-9_]/g, "_")}) then`,
          `    Controls["${luaEscape(c.safeName)}"].Value = tonumber(m_${c.safeName.replace(/[^A-Za-z0-9_]/g, "_")})`,
          `  end`,
        ].join("\n");
      }
      return [
        `  local m_${c.safeName.replace(/[^A-Za-z0-9_]/g, "_")} = string.match(data, "${luaEscape(c.responsePattern!)}")`,
        `  if m_${c.safeName.replace(/[^A-Za-z0-9_]/g, "_")} ~= nil then`,
        `    Controls["${luaEscape(c.safeName)}"].String = tostring(m_${c.safeName.replace(/[^A-Za-z0-9_]/g, "_")})`,
        `  end`,
      ].join("\n");
    });

  const handlerBlocks = controls
    .filter((c) => c.controlType !== "Indicator")
    .map((c) => buildControlHandler(spec, c));

  const source = `-- ${spec.manufacturer} ${spec.model} Q-SYS Plugin
-- Generated by q-sys-mcp (${new Date().toISOString()})

PluginInfo = {
  Name = "${luaEscape(displayName)}",
  Version = "${luaEscape(version)}",
  BuildVersion = "${luaEscape(version)}",
  Id = "${luaEscape(pluginId)}",
  Author = "${luaEscape(author)}",
  Description = "${luaEscape(description)}"
}

function GetColor(props)
  return { 46, 125, 198 }
end

function GetPrettyName(props)
  return "${luaEscape(spec.manufacturer)} ${luaEscape(spec.model)} (" .. PluginInfo.Version .. ")"
end

function GetPages(props)
  return { { name = "Control" } }
end

function GetProperties()
  local props = {}
${propLines.join("\n")}
  return props
end

function RectifyProperties(props)
  return props
end

function GetControls(props)
  local ctrls = {}
${controlDefLines.join("\n")}
  return ctrls
end

function GetControlLayout(props)
  local layout = {}
  local graphics = {}
${graphicLines.join("\n")}
${layoutLines.join("\n")}
  return layout, graphics
end

if Controls then
  -- Q-SYS Status Codes: 0=OK, 1=Compromised, 2=Fault, 3=Not Present, 4=Missing, 5=Initializing
  local StatusState = { OK = 0, COMPROMISED = 1, FAULT = 2, NOTPRESENT = 3, MISSING = 4, INITIALIZING = 5 }

  local function SetStatus(code, msg)
    Controls["Status"].Value = code
    Controls["Status"].String = msg or ""
  end

  local function DebugLog(category, msg)
    local mode = Properties["Debug Print"].Value
    if mode == "All" or mode == category then
      print("[" .. PluginInfo.Name .. "] " .. tostring(msg))
    end
  end

  local function ParseResponse(data)
    if not data or #data == 0 then return end
    DebugLog("Tx/Rx", "RX: " .. tostring(data))
${feedbackBlocks.length > 0 ? feedbackBlocks.join("\n") : "    -- Add protocol-specific response parsing here"}
  end

${runtimeTransport}

  -- Periodic polling / heartbeat timer
  local PollTimer = Timer.New()
  PollTimer.EventHandler = function()
${pollCommands.length > 0 ? pollCommands.join("\n") : "    -- No poll commands configured"}
  end
  PollTimer:Start(tonumber(Properties["Poll Interval"].Value) or ${pollInterval})

  Controls["Reconnect"].EventHandler = function()
    DebugLog("Function Calls", "Manual reconnect requested")
    ConnectDevice()
  end

${handlerBlocks.join("\n\n")}

  -- Initialize connection on startup
  ConnectDevice()
end
`;

  return { filename, pluginId, source };
}

function buildRuntimeTransport(spec: QplugSpec, lineEnding: string): string {
  if (spec.protocol === "tcp") {
    return `  local Socket = TcpSocket.New()
  Socket.ReadTimeout = 0
  Socket.WriteTimeout = 5
  Socket.ReconnectTimeout = 5

  function SendCommand(cmd)
    if not Socket.IsConnected then
      DebugLog("Tx/Rx", "Cannot send (disconnected): " .. tostring(cmd))
      return
    end
    DebugLog("Tx/Rx", "TX: " .. tostring(cmd))
    Socket:Write(tostring(cmd) .. "${lineEnding}")
  end

  function ConnectDevice()
    local ip = Properties["IP Address"].Value
    local port = tonumber(Properties["Port"].Value) or ${spec.defaultPort ?? 23}
    if not ip or #ip == 0 then
      SetStatus(StatusState.NOTPRESENT, "IP Address not configured")
      return
    end
    SetStatus(StatusState.INITIALIZING, "Connecting to " .. ip .. ":" .. tostring(port))
    if Socket.IsConnected then Socket:Disconnect() end
    Socket:Connect(ip, port)
  end

  Socket.Connected = function()
    SetStatus(StatusState.OK, "Connected")
    DebugLog("Function Calls", "TCP Connected")
  end

  Socket.Reconnect = function()
    SetStatus(StatusState.INITIALIZING, "Reconnecting...")
  end

  Socket.Closed = function()
    SetStatus(StatusState.MISSING, "Connection closed")
  end

  Socket.Error = function(_, err)
    SetStatus(StatusState.FAULT, "Socket error: " .. tostring(err))
  end

  Socket.Timeout = function(_, err)
    SetStatus(StatusState.COMPROMISED, "Socket timeout: " .. tostring(err))
  end

  Socket.Data = function()
    local line = Socket:ReadLine(TcpSocket.EOL.Any)
    while line ~= nil do
      ParseResponse(line)
      line = Socket:ReadLine(TcpSocket.EOL.Any)
    end
  end`;
  }

  if (spec.protocol === "udp") {
    return `  local Udp = UdpSocket.New()

  function SendCommand(cmd)
    local ip = Properties["IP Address"].Value
    local port = tonumber(Properties["Port"].Value) or ${spec.defaultPort ?? 9000}
    DebugLog("Tx/Rx", "UDP TX -> " .. ip .. ":" .. tostring(port) .. " " .. tostring(cmd))
    Udp:Send(ip, port, tostring(cmd) .. "${lineEnding}")
  end

  function ConnectDevice()
    local ip = Properties["IP Address"].Value
    if not ip or #ip == 0 then
      SetStatus(StatusState.NOTPRESENT, "IP Address not configured")
      return
    end
    Udp:Open()
    SetStatus(StatusState.OK, "UDP Ready (" .. ip .. ")")
  end

  Udp.Data = function(_, packet)
    ParseResponse(packet.Data)
  end`;
  }

  if (spec.protocol === "serial") {
    return `  local Serial = SerialPorts and SerialPorts[1] or nil

  function SendCommand(cmd)
    if not Serial then
      SetStatus(StatusState.NOTPRESENT, "No SerialPort connected")
      return
    end
    DebugLog("Tx/Rx", "SERIAL TX: " .. tostring(cmd))
    Serial:Write(tostring(cmd) .. "${lineEnding}")
  end

  function ConnectDevice()
    if not Serial then
      SetStatus(StatusState.NOTPRESENT, "Wire a Serial Port to this plugin")
      return
    end
    local baud = tonumber(Properties["Baud Rate"].Value) or ${spec.baudRate ?? 9600}
    Serial:Open(baud, 8, "N")
    SetStatus(StatusState.OK, "Serial Open @ " .. tostring(baud))
  end

  if Serial then
    Serial.Data = function()
      local line = Serial:ReadLine(SerialPorts.EOL.Any)
      while line ~= nil do
        ParseResponse(line)
        line = Serial:ReadLine(SerialPorts.EOL.Any)
      end
    end
    Serial.Error = function(_, err)
      SetStatus(StatusState.FAULT, "Serial error: " .. tostring(err))
    end
  end`;
  }

  // HTTP / REST protocol
  const authHeaderBlock =
    spec.httpAuthType === "bearer"
      ? `    if Properties["API Token"] and #Properties["API Token"].Value > 0 then
      headers["Authorization"] = "Bearer " .. Properties["API Token"].Value
    end`
      : spec.httpAuthType === "api_key_header"
        ? `    if Properties["API Token"] and #Properties["API Token"].Value > 0 then
      headers["${luaEscape(spec.httpApiKeyHeader ?? "X-API-Key")}"] = Properties["API Token"].Value
    end`
        : "";

  return `  local function BuildUrl(path)
    local scheme = Properties["Use HTTPS"].Value and "https" or "http"
    local ip = Properties["IP Address"].Value
    local port = tonumber(Properties["Port"].Value) or ${spec.defaultPort ?? 80}
    return string.format("%s://%s:%d%s", scheme, ip, port, path)
  end

  function SendHttpRequest(method, path, body)
    local headers = { ["Content-Type"] = "application/json", ["Accept"] = "application/json" }
${authHeaderBlock}
    local url = BuildUrl(path)
    DebugLog("Tx/Rx", method .. " " .. url .. (body and (" body=" .. body) or ""))
    HttpClient.Upload({
      Url = url,
      Method = method,
      Headers = headers,
      Data = body or "",
      Timeout = 5,
      EventHandler = function(_, code, data, err)
        if code >= 200 and code < 300 then
          SetStatus(StatusState.OK, "HTTP " .. tostring(code))
          ParseResponse(data)
        else
          SetStatus(StatusState.FAULT, "HTTP " .. tostring(code) .. ": " .. tostring(err or data))
        end
      end
    })
  end

  function SendCommand(path)
    SendHttpRequest("GET", path, "")
  end

  function ConnectDevice()
    local ip = Properties["IP Address"].Value
    if not ip or #ip == 0 then
      SetStatus(StatusState.NOTPRESENT, "IP Address not configured")
      return
    end
    SetStatus(StatusState.OK, "HTTP Ready (" .. ip .. ")")
  end`;
}

function buildControlHandler(
  spec: QplugSpec,
  c: QplugControlSpec & { safeName: string; label: string }
): string {
  const name = luaEscape(c.safeName);

  if (spec.protocol === "http") {
    const method = c.httpMethod ?? "POST";
    const path = luaEscape(c.httpPath ?? `/api/${c.safeName}`);
    const bodyExpr = c.httpBodyTemplate
      ? `string.gsub("${luaEscape(c.httpBodyTemplate)}", "{{value}}", tostring(val))`
      : `""`;
    if (c.controlType === "Button") {
      return `  Controls["${name}"].EventHandler = function(ctrl)
    local val = ctrl.Boolean and "true" or "false"
    SendHttpRequest("${method}", "${path}", ${bodyExpr})
  end`;
    }
    if (c.controlType === "Knob") {
      return `  Controls["${name}"].EventHandler = function(ctrl)
    local val = ctrl.Value
    SendHttpRequest("${method}", "${path}", ${bodyExpr})
  end`;
    }
    return `  Controls["${name}"].EventHandler = function(ctrl)
    local val = ctrl.String
    SendHttpRequest("${method}", "${path}", ${bodyExpr})
  end`;
  }

  // TCP / UDP / Serial
  if (c.controlType === "Button") {
    if (c.buttonType === "Trigger") {
      return `  Controls["${name}"].EventHandler = function()
    SendCommand("${luaEscape(c.commandOn ?? c.safeName)}")
  end`;
    }
    return `  Controls["${name}"].EventHandler = function(ctrl)
    if ctrl.Boolean then
      SendCommand("${luaEscape(c.commandOn ?? `${c.safeName}_ON`)}")
    else
      SendCommand("${luaEscape(c.commandOff ?? `${c.safeName}_OFF`)}")
    end
  end`;
  }

  if (c.controlType === "Knob") {
    const tpl = luaEscape(c.commandTemplate ?? `${c.safeName} {{value}}`);
    return `  Controls["${name}"].EventHandler = function(ctrl)
    local cmd = string.gsub("${tpl}", "{{value}}", tostring(math.floor(ctrl.Value + 0.5)))
    SendCommand(cmd)
  end`;
  }

  const tpl = luaEscape(c.commandTemplate ?? `${c.safeName} {{value}}`);
  return `  Controls["${name}"].EventHandler = function(ctrl)
    local cmd = string.gsub("${tpl}", "{{value}}", ctrl.String)
    SendCommand(cmd)
  end`;
}

/**
 * Static validator for Q-SYS .qplug Lua plugin files.
 */
export function validateQplug(source: string): QplugValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const requiredPatterns: Array<{ pattern: RegExp; message: string }> = [
    { pattern: /PluginInfo\s*=\s*\{/, message: "Missing required top-level `PluginInfo = { ... }` table." },
    { pattern: /Name\s*=\s*["'][^"']+["']/, message: "Missing `Name` inside PluginInfo." },
    { pattern: /Version\s*=\s*["'][^"']+["']/, message: "Missing `Version` inside PluginInfo." },
    { pattern: /Id\s*=\s*["'][^"']+["']/, message: "Missing `Id` inside PluginInfo (must be a unique GUID/UUID)." },
    { pattern: /function\s+GetProperties\s*\(/, message: "Missing required `function GetProperties()` callback." },
    { pattern: /function\s+GetControls\s*\(/, message: "Missing required `function GetControls(props)` callback." },
    { pattern: /function\s+GetControlLayout\s*\(/, message: "Missing required `function GetControlLayout(props)` callback." },
    { pattern: /if\s+Controls\s+then/, message: "Missing `if Controls then ... end` runtime guard (required so Q-SYS Designer can load the plugin in Design mode)." },
  ];

  for (const req of requiredPatterns) {
    if (!req.pattern.test(source)) {
      errors.push(req.message);
    }
  }

  // Check for banned/unsafe Lua calls in Q-SYS sandbox
  if (/\bos\.execute\s*\(/.test(source)) {
    errors.push("`os.execute()` is not permitted in the Q-SYS Lua sandbox.");
  }
  if (/\bwhile\s+true\s+do\b/.test(source)) {
    warnings.push("Detected `while true do` loop — avoid blocking loops in Q-SYS Lua; use `Timer.New()` instead.");
  }
  if (!/IndicatorType\s*=\s*["']Status["']/.test(source)) {
    warnings.push("No Status Indicator control found. Adding a `Status` indicator lets Q-SYS Core and this MCP server monitor the device's health.");
  }

  // Basic Lua block balance check (strip comments and double-quoted strings)
  const stripped = source
    .replace(/--\[\[[\s\S]*?\]\]/g, "")
    .replace(/--[^\n]*/g, "")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/'(?:\\.|[^'\\])*'/g, "''");

  const openers = (stripped.match(/\b(function|if|for|while)\b/g) ?? []).length;
  const closers = (stripped.match(/\bend\b/g) ?? []).length;
  if (openers !== closers) {
    errors.push(
      `Lua block mismatch: found ${openers} block opener(s) (function/if/for/while) vs ${closers} \`end\` keyword(s).`
    );
  }

  const nameMatch = source.match(/PluginInfo[\s\S]*?Name\s*=\s*["']([^"']+)["']/);
  const versionMatch = source.match(/PluginInfo[\s\S]*?Version\s*=\s*["']([^"']+)["']/);
  const idMatch = source.match(/PluginInfo[\s\S]*?Id\s*=\s*["']([^"']+)["']/);
  const controlMatches = source.match(/ControlType\s*=\s*["']/g) ?? [];

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    summary: {
      pluginName: nameMatch?.[1],
      version: versionMatch?.[1],
      id: idMatch?.[1],
      estimatedControls: controlMatches.length,
      lineCount: source.split("\n").length,
    },
  };
}
