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

const MAX_REGISTRY_JSON_BYTES = 32_768;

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

  if (!/^\d+(\.\d+){0,3}$/.test(version)) {
    throw new Error(
      `Invalid plugin version "${version}". Expected 1-4 dot-separated numeric parts (e.g. "1.0.0.0").`
    );
  }
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(pluginId)) {
    throw new Error(
      `Invalid pluginId "${pluginId}". Expected 1-128 characters matching [A-Za-z0-9._-].`
    );
  }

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
  local RegistryOrder = {}
  local Sockets = {}
  local PollTimers = {}
  local Statuses = {}

  local function DebugLog(msg)
    if Properties["Debug Print"].Value == "All" then
      print("[MCP Dynamic Host] " .. tostring(msg))
    end
  end

  local function DecodeEol(le, fallback)
    if le == nil then return fallback end
    if le == "\\\\r\\\\n" or le == "\\r\\n" then return "\\r\\n" end
    if le == "\\\\r" or le == "\\r" then return "\\r" end
    if le == "\\\\n" or le == "\\n" then return "\\n" end
    if le == "" then return "" end
    return tostring(le)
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

  local function SerializeRegistry()
    local arr = {}
    for _, id in ipairs(RegistryOrder) do
      if Registry[id] then
        table.insert(arr, Registry[id])
      end
    end
    local ok, encoded = pcall(json.encode, arr)
    if ok then
      return encoded
    end
    return "[]"
  end

  local function DeviceConfigEqual(a, b)
    if not a or not b then return false end
    return a.protocol == b.protocol
      and a.host == b.host
      and tonumber(a.port) == tonumber(b.port)
      and DecodeEol(a.lineEnding, "") == DecodeEol(b.lineEnding, "")
      and (a.pollCommand or "") == (b.pollCommand or "")
      and (tonumber(a.pollIntervalSec) or 0) == (tonumber(b.pollIntervalSec) or 0)
  end

  local function SendRawToDevice(dev, payload, method, httpPath)
    local text = tostring(payload or "")
    if dev.protocol == "tcp" then
      if Sockets[dev.id] and Sockets[dev.id].IsConnected then
        Sockets[dev.id]:Write(text .. DecodeEol(dev.lineEnding, "\\r\\n"))
      end
    elseif dev.protocol == "udp" then
      local u = UdpSocket.New()
      u:Open()
      u:Send(dev.host, tonumber(dev.port), text .. DecodeEol(dev.lineEnding, ""))
      u:Close()
    elseif dev.protocol == "http" then
      HttpClient.Upload({
        Url = "http://" .. dev.host .. ":" .. tostring(dev.port) .. (httpPath or "/"),
        Method = method or "POST",
        Data = text,
        Timeout = 5,
        EventHandler = function(_, code, data)
          Controls["LastResponseJson"].String = json.encode({ deviceId = dev.id, status = code, data = data })
        end
      })
    end
  end

  local function StopDevice(id)
    if PollTimers[id] then
      PollTimers[id]:Stop()
      PollTimers[id] = nil
    end
    if Sockets[id] then
      if Sockets[id].IsConnected then Sockets[id]:Disconnect() end
      Sockets[id] = nil
    end
  end

  local function StartDevice(dev)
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

    if dev.pollCommand and #tostring(dev.pollCommand) > 0 then
      local interval = tonumber(dev.pollIntervalSec) or 30
      if interval < 1 then interval = 1 end
      local t = Timer.New()
      t.EventHandler = function()
        local current = Registry[dev.id] or dev
        local pollMethod = current.protocol == "http" and "GET" or nil
        local pollPath = current.protocol == "http" and tostring(current.pollCommand) or nil
        local pollData = current.protocol == "http" and "" or tostring(current.pollCommand)
        SendRawToDevice(current, pollData, pollMethod, pollPath)
      end
      PollTimers[dev.id] = t
      t:Start(interval)
    end
  end

  local function SyncRegistry(rawJson)
    if not rawJson or #rawJson == 0 then return end
    local ok, parsed = pcall(json.decode, rawJson)
    if not ok or type(parsed) ~= "table" then
      DebugLog("Invalid DeviceRegistryJson")
      return
    end

    local nextOrder = {}
    local seen = {}
    for _, dev in ipairs(parsed) do
      if type(dev) == "table" and dev.id and dev.host and dev.port then
        seen[dev.id] = dev
        table.insert(nextOrder, dev.id)
      end
    end

    for id, _ in pairs(Registry) do
      if not seen[id] then
        StopDevice(id)
        Registry[id] = nil
        Statuses[id] = nil
      end
    end

    for _, id in ipairs(nextOrder) do
      local dev = seen[id]
      local prev = Registry[id]
      Registry[id] = dev
      if not prev or not DeviceConfigEqual(prev, dev) then
        StopDevice(id)
        StartDevice(dev)
      elseif Statuses[id] then
        Statuses[id].name = dev.name or dev.id
      end
    end

    RegistryOrder = nextOrder
    PublishStatuses()
  end

  local function DispatchCommand(rawJson)
    if not rawJson or #rawJson == 0 then return end
    local ok, req = pcall(json.decode, rawJson)
    if not ok or type(req) ~= "table" then return end

    if req.op == "upsert" and type(req.device) == "table" and req.device.id and req.device.host and req.device.port then
      local dev = req.device
      local prev = Registry[dev.id]
      if not prev then
        table.insert(RegistryOrder, dev.id)
      end
      Registry[dev.id] = dev
      if not prev or not DeviceConfigEqual(prev, dev) then
        StopDevice(dev.id)
        StartDevice(dev)
      elseif Statuses[dev.id] then
        Statuses[dev.id].name = dev.name or dev.id
      end
      Controls["DeviceRegistryJson"].String = SerializeRegistry()
      Controls["LastResponseJson"].String = json.encode({ op = "upsert", deviceId = dev.id, ok = true })
      PublishStatuses()
      return
    end

    if req.op == "remove" and req.deviceId then
      StopDevice(req.deviceId)
      Registry[req.deviceId] = nil
      Statuses[req.deviceId] = nil
      local filtered = {}
      for _, id in ipairs(RegistryOrder) do
        if id ~= req.deviceId then table.insert(filtered, id) end
      end
      RegistryOrder = filtered
      Controls["DeviceRegistryJson"].String = SerializeRegistry()
      Controls["LastResponseJson"].String = json.encode({ op = "remove", deviceId = req.deviceId, ok = true })
      PublishStatuses()
      return
    end

    if not req.deviceId then return end
    local dev = Registry[req.deviceId]
    if not dev then
      Controls["LastResponseJson"].String = json.encode({ deviceId = req.deviceId, error = "Unknown deviceId" })
      return
    end

    local payload = req.command or ""
    if type(dev.commands) == "table" and req.command and dev.commands[req.command] ~= nil then
      payload = dev.commands[req.command]
    end
    SendRawToDevice(dev, payload, req.method, req.path)
  end

  Controls["DeviceRegistryJson"].EventHandler = function(ctrl)
    SyncRegistry(ctrl.String)
  end

  Controls["CommandJson"].EventHandler = function(ctrl)
    DispatchCommand(ctrl.String)
  end

  SyncRegistry(Controls["DeviceRegistryJson"].String)
  PublishStatuses()
end
`;

  return {
    filename: "QSYS_MCP_Dynamic_Device_Host.qplug",
    pluginId,
    source,
  };
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, idx) => deepEqualJson(item, b[idx]));
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
  const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => deepEqualJson(objA[k], objB[k]));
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
    const beforeDevices = await readRegistry();
    const previousDevice = beforeDevices.find((d) => d.id === options.device!.id) ?? null;

    const projected = [...beforeDevices];
    const idx = projected.findIndex((d) => d.id === options.device!.id);
    if (idx >= 0) projected[idx] = options.device;
    else projected.push(options.device);

    const projectedJson = JSON.stringify(projected);
    if (Buffer.byteLength(projectedJson, "utf8") > MAX_REGISTRY_JSON_BYTES) {
      throw new Error(
        `Device registry exceeds ${MAX_REGISTRY_JSON_BYTES} byte Text control limit.`
      );
    }

    // Dispatch atomic single-device upsert to Lua owner first to avoid JS read-modify-write races
    await core.client.setComponentValues(compName, [
      {
        Name: "CommandJson",
        Value: JSON.stringify({ op: "upsert", device: options.device }),
      },
    ]);

    // Sync DeviceRegistryJson if running against a passive mock or pre-atomic plugin
    const afterDevices = await readRegistry();
    const afterMatch = afterDevices.find((d) => d.id === options.device!.id);
    let totalDevices = afterDevices.length;
    if (!deepEqualJson(afterMatch, options.device)) {
      await core.client.setComponentValues(compName, [
        { Name: "DeviceRegistryJson", Value: projectedJson },
      ]);
      totalDevices = projected.length;
    }

    manager.recordAudit({
      coreId: core.config.id,
      action: "dynamic_device",
      target: `${compName}:${options.device.id}`,
      previousValue: previousDevice,
      newValue: { action: "upsert", device: options.device },
    });

    return {
      coreId: core.config.id,
      hostComponent: compName,
      action: "upsert",
      device: options.device,
      totalDevices,
    };
  }

  if (options.action === "remove") {
    if (!options.deviceId) throw new Error("`deviceId` is required for action='remove'.");
    const beforeDevices = await readRegistry();
    const previousDevice = beforeDevices.find((d) => d.id === options.deviceId) ?? null;

    await core.client.setComponentValues(compName, [
      { Name: "CommandJson", Value: JSON.stringify({ op: "remove", deviceId: options.deviceId }) },
    ]);

    const afterDevices = await readRegistry();
    let totalDevices = afterDevices.length;
    if (afterDevices.some((d) => d.id === options.deviceId)) {
      const filtered = beforeDevices.filter((d) => d.id !== options.deviceId);
      await core.client.setComponentValues(compName, [
        { Name: "DeviceRegistryJson", Value: JSON.stringify(filtered) },
      ]);
      totalDevices = filtered.length;
    }

    manager.recordAudit({
      coreId: core.config.id,
      action: "dynamic_device",
      target: `${compName}:${options.deviceId}`,
      previousValue: previousDevice,
      newValue: { action: "remove" },
    });

    return {
      coreId: core.config.id,
      hostComponent: compName,
      action: "remove",
      removedDeviceId: options.deviceId,
      totalDevices,
    };
  }

  // send_command
  if (!options.deviceId || options.command === undefined) {
    throw new Error("`deviceId` and `command` are required for action='send_command'.");
  }
  const cmdObj = {
    deviceId: options.deviceId,
    command: options.command,
    ...(options.httpMethod ? { method: options.httpMethod } : {}),
    ...(options.httpPath ? { path: options.httpPath } : {}),
  };
  const cmdPayload = JSON.stringify(cmdObj);
  await core.client.setComponentValues(compName, [{ Name: "CommandJson", Value: cmdPayload }]);

  manager.recordAudit({
    coreId: core.config.id,
    action: "dynamic_device",
    target: `${compName}:${options.deviceId}`,
    newValue: { action: "send_command", ...cmdObj },
  });

  return {
    coreId: core.config.id,
    hostComponent: compName,
    action: "send_command",
    dispatched: cmdObj,
  };
}
