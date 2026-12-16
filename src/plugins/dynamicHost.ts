import crypto from "node:crypto";
import type { CoreManager } from "../qrc/manager.js";

export interface DynamicDeviceDefinition {
  id: string;
  name: string;
  protocol: "tcp" | "udp" | "http";
  host: string;
  port: number;
  lineEnding?: "\\r\\n" | "\\r" | "\\n" | "";
  pollCommand?: string;
  pollIntervalSec?: number;
  commands?: Record<string, string>;
}

/**
 * Generates the reusable Q-SYS Companion "Dynamic Device Host" .qplug Lua plugin.
 * Drop this plugin into a Q-SYS design ONCE (with Script Access = External/All),
 * and the MCP server can dynamically register, update, remove, and command third-party
 * IP devices at runtime without reopening Q-SYS Designer or redeploying the design.
 */
export function generateDynamicHostQplug(options?: {
  pluginId?: string;
  version?: string;
}): { filename: string; pluginId: string; source: string } {
  const pluginId = options?.pluginId ?? crypto.randomUUID();
  const version = options?.version ?? "1.0.0.0";

  const source = `-- Q-SYS MCP Companion Dynamic Device Host
-- Drop into Q-SYS Designer ONCE, set Code Name = "MCP_Dynamic_Host" and Script Access = "External" (or "All").
-- Lets q-sys-mcp dynamically register, poll, and control third-party TCP/UDP/HTTP devices live!

PluginInfo = {
  Name = "Q-SYS MCP~Dynamic Device Host",
  Version = "${version}",
  BuildVersion = "${version}",
  Id = "${pluginId}",
  Author = "Q-SYS MCP",
  Description = "Reusable runtime bridge that hosts dynamically registered TCP/UDP/HTTP third-party devices managed by q-sys-mcp."
}

function GetColor(props)
  return { 24, 144, 120 }
end

function GetPrettyName(props)
  return "Q-SYS MCP Dynamic Device Host (" .. PluginInfo.Version .. ")"
end

function GetPages(props)
  return { { name = "Host" } }
end

function GetProperties()
  return {
    { Name = "Debug Print", Type = "enum", Choices = { "None", "All" }, Value = "None" }
  }
end

function RectifyProperties(props)
  return props
end

function GetControls(props)
  return {
    { Name = "Status", ControlType = "Indicator", IndicatorType = "Status", PinStyle = "Output", UserPin = true, Count = 1 },
    { Name = "DeviceRegistryJson", ControlType = "Text", PinStyle = "Both", UserPin = true, Count = 1 },
    { Name = "CommandJson", ControlType = "Text", PinStyle = "Input", UserPin = true, Count = 1 },
    { Name = "LastResponseJson", ControlType = "Text", PinStyle = "Output", UserPin = true, Count = 1 },
    { Name = "DeviceStatusesJson", ControlType = "Text", PinStyle = "Output", UserPin = true, Count = 1 }
  }
end

function GetControlLayout(props)
  local layout = {}
  local graphics = {
    { Type = "Header", Text = "Q-SYS MCP Dynamic Device Host", Position = { 8, 8 }, Size = { 384, 36 }, FontSize = 15, HTextAlign = "Center" },
    { Type = "Label", Text = "Registry JSON", Position = { 16, 98 }, Size = { 120, 24 }, HTextAlign = "Left" },
    { Type = "Label", Text = "Command JSON", Position = { 16, 134 }, Size = { 120, 24 }, HTextAlign = "Left" },
    { Type = "Label", Text = "Last Response", Position = { 16, 170 }, Size = { 120, 24 }, HTextAlign = "Left" },
    { Type = "Label", Text = "Device Statuses", Position = { 16, 206 }, Size = { 120, 24 }, HTextAlign = "Left" }
  }
  layout["Status"] = { PrettyName = "Host~Status", Position = { 16, 52 }, Size = { 368, 32 } }
  layout["DeviceRegistryJson"] = { PrettyName = "Host~DeviceRegistryJson", Style = "Text", Position = { 144, 98 }, Size = { 240, 24 } }
  layout["CommandJson"] = { PrettyName = "Host~CommandJson", Style = "Text", Position = { 144, 134 }, Size = { 240, 24 } }
  layout["LastResponseJson"] = { PrettyName = "Host~LastResponseJson", Style = "Text", Position = { 144, 170 }, Size = { 240, 24 } }
  layout["DeviceStatusesJson"] = { PrettyName = "Host~DeviceStatusesJson", Style = "Text", Position = { 144, 206 }, Size = { 240, 24 } }
  return layout, graphics
end

if Controls then
  local json = require("rapidjson")
  local StatusState = { OK = 0, COMPROMISED = 1, FAULT = 2, NOTPRESENT = 3, MISSING = 4, INITIALIZING = 5 }

  local Registry = {}
  local Sockets = {}
  local Statuses = {}

  local function DebugLog(msg)
    if Properties["Debug Print"].Value == "All" then
      print("[MCP Dynamic Host] " .. tostring(msg))
    end
  end

  local function PublishStatuses()
    local ok, encoded = pcall(json.encode, Statuses)
    if ok then
      Controls["DeviceStatusesJson"].String = encoded
    end
    local count = 0
    local faults = 0
    for _, st in pairs(Statuses) do
      count = count + 1
      if st.state ~= "ok" then faults = faults + 1 end
    end
    if count == 0 then
      Controls["Status"].Value = StatusState.OK
      Controls["Status"].String = "Ready (0 dynamic devices)"
    elseif faults > 0 then
      Controls["Status"].Value = StatusState.COMPROMISED
      Controls["Status"].String = tostring(count - faults) .. "/" .. tostring(count) .. " devices OK"
    else
      Controls["Status"].Value = StatusState.OK
      Controls["Status"].String = tostring(count) .. " dynamic device(s) OK"
    end
  end

  local function CloseAllSockets()
    for id, sock in pairs(Sockets) do
      if sock.IsConnected then sock:Disconnect() end
      Sockets[id] = nil
    end
  end

  local function SyncRegistry(rawJson)
    if not rawJson or #rawJson == 0 then return end
    local ok, parsed = pcall(json.decode, rawJson)
    if not ok or type(parsed) ~= "table" then
      DebugLog("Invalid DeviceRegistryJson")
      return
    end
    CloseAllSockets()
    Registry = {}
    Statuses = {}
    for _, dev in ipairs(parsed) do
      if dev.id and dev.host and dev.port then
        Registry[dev.id] = dev
        Statuses[dev.id] = { id = dev.id, name = dev.name or dev.id, state = "initializing", message = "Registered" }
        if dev.protocol == "tcp" then
          local s = TcpSocket.New()
          s.ReconnectTimeout = 5
          s.Connected = function()
            Statuses[dev.id] = { id = dev.id, name = dev.name or dev.id, state = "ok", message = "TCP Connected" }
            PublishStatuses()
          end
          s.Error = function(_, err)
            Statuses[dev.id] = { id = dev.id, name = dev.name or dev.id, state = "fault", message = tostring(err) }
            PublishStatuses()
          end
          s.Closed = function()
            Statuses[dev.id] = { id = dev.id, name = dev.name or dev.id, state = "missing", message = "Closed" }
            PublishStatuses()
          end
          s.Data = function()
            local line = s:ReadLine(TcpSocket.EOL.Any)
            while line ~= nil do
              Controls["LastResponseJson"].String = json.encode({ deviceId = dev.id, data = line })
              line = s:ReadLine(TcpSocket.EOL.Any)
            end
          end
          Sockets[dev.id] = s
          s:Connect(dev.host, tonumber(dev.port))
        else
          Statuses[dev.id] = { id = dev.id, name = dev.name or dev.id, state = "ok", message = string.upper(dev.protocol or "http") .. " Ready" }
        end
      end
    end
    PublishStatuses()
  end

  local function DispatchCommand(rawJson)
    if not rawJson or #rawJson == 0 then return end
    local ok, req = pcall(json.decode, rawJson)
    if not ok or type(req) ~= "table" or not req.deviceId then return end
    local dev = Registry[req.deviceId]
    if not dev then
      Controls["LastResponseJson"].String = json.encode({ deviceId = req.deviceId, error = "Unknown deviceId" })
      return
    end
    local payload = req.command or ""
    if dev.protocol == "tcp" and Sockets[dev.id] and Sockets[dev.id].IsConnected then
      Sockets[dev.id]:Write(payload .. (dev.lineEnding or "\\r\\n"))
    elseif dev.protocol == "udp" then
      local u = UdpSocket.New()
      u:Open()
      u:Send(dev.host, tonumber(dev.port), payload .. (dev.lineEnding or ""))
      u:Close()
    elseif dev.protocol == "http" then
      HttpClient.Upload({
        Url = "http://" .. dev.host .. ":" .. tostring(dev.port) .. (req.path or "/"),
        Method = req.method or "POST",
        Data = payload,
        Timeout = 5,
        EventHandler = function(_, code, data)
          Controls["LastResponseJson"].String = json.encode({ deviceId = dev.id, status = code, data = data })
        end
      })
    end
  end

  Controls["DeviceRegistryJson"].EventHandler = function(ctrl)
    SyncRegistry(ctrl.String)
  end

  Controls["CommandJson"].EventHandler = function(ctrl)
    DispatchCommand(ctrl.String)
  end

  PublishStatuses()
end
`;

  return {
    filename: "QSYS_MCP_Dynamic_Device_Host.qplug",
    pluginId,
    source,
  };
}

/**
 * Manages dynamically registered devices hosted inside the companion MCP_Dynamic_Host plugin via QRC.
 */
export async function manageDynamicDevice(
  manager: CoreManager,
  options: {
    coreId?: string;
    hostComponentName?: string;
    action: "list" | "upsert" | "remove" | "send_command" | "get_statuses";
    device?: DynamicDeviceDefinition;
    deviceId?: string;
    command?: string;
    httpMethod?: string;
    httpPath?: string;
  }
): Promise<unknown> {
  const core = manager.resolveCore(options.coreId);
  const compName = options.hostComponentName ?? "MCP_Dynamic_Host";

  const readRegistry = async (): Promise<DynamicDeviceDefinition[]> => {
    const res = await core.client.getComponentValues(compName, ["DeviceRegistryJson"]);
    const raw = res.Controls[0]?.String ?? "";
    if (!raw.trim()) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as DynamicDeviceDefinition[]) : [];
    } catch {
      return [];
    }
  };

  if (options.action === "list") {
    const devices = await readRegistry();
    return { coreId: core.config.id, hostComponent: compName, count: devices.length, devices };
  }

  if (options.action === "get_statuses") {
    const res = await core.client.getComponentValues(compName, [
      "DeviceStatusesJson",
      "LastResponseJson",
    ]);
    const parseOrRaw = (s?: string) => {
      if (!s) return null;
      try {
        return JSON.parse(s);
      } catch {
        return s;
      }
    };
    return {
      coreId: core.config.id,
      hostComponent: compName,
      statuses: parseOrRaw(res.Controls[0]?.String),
      lastResponse: parseOrRaw(res.Controls[1]?.String),
    };
  }

  manager.assertWritable(core, `${compName}.${options.action}`);

  if (options.action === "upsert") {
    if (!options.device) throw new Error("`device` definition is required for action='upsert'.");
    const devices = await readRegistry();
    const idx = devices.findIndex((d) => d.id === options.device!.id);
    if (idx >= 0) devices[idx] = options.device;
    else devices.push(options.device);

    await core.client.setComponentValues(compName, [
      { Name: "DeviceRegistryJson", Value: JSON.stringify(devices) },
    ]);
    return {
      coreId: core.config.id,
      hostComponent: compName,
      action: "upsert",
      device: options.device,
      totalDevices: devices.length,
    };
  }

  if (options.action === "remove") {
    if (!options.deviceId) throw new Error("`deviceId` is required for action='remove'.");
    const devices = (await readRegistry()).filter((d) => d.id !== options.deviceId);
    await core.client.setComponentValues(compName, [
      { Name: "DeviceRegistryJson", Value: JSON.stringify(devices) },
    ]);
    return {
      coreId: core.config.id,
      hostComponent: compName,
      action: "remove",
      removedDeviceId: options.deviceId,
      totalDevices: devices.length,
    };
  }

  // send_command
  if (!options.deviceId || options.command === undefined) {
    throw new Error("`deviceId` and `command` are required for action='send_command'.");
  }
  const cmdPayload = JSON.stringify({
    deviceId: options.deviceId,
    command: options.command,
    ...(options.httpMethod ? { method: options.httpMethod } : {}),
    ...(options.httpPath ? { path: options.httpPath } : {}),
  });
  await core.client.setComponentValues(compName, [{ Name: "CommandJson", Value: cmdPayload }]);
  return {
    coreId: core.config.id,
    hostComponent: compName,
    action: "send_command",
    dispatched: JSON.parse(cmdPayload),
  };
}
