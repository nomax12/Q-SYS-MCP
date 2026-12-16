import net from "node:net";
import {
  QSYS_STATUS_LABELS,
  QsysStatusCode,
  type QrcComponentInfo,
  type QrcControlInfo,
  type QrcEngineStatus,
  type QrcJsonRpcRequest,
} from "../qrc/types.js";

interface MockComponent {
  info: QrcComponentInfo;
  controls: Map<string, QrcControlInfo>;
}

interface MockChangeGroup {
  controls: Set<string>;
  componentControls: Array<{ component: string; control: string }>;
  dirty: boolean;
}

export interface MockCoreOptions {
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  injectInitialIssues?: boolean;
}

/**
 * In-memory mock Q-SYS Core speaking null-terminated QRC JSON-RPC 2.0 over TCP.
 * Great for offline testing and demos before connecting to a physical Core.
 */
export class MockQsysCore {
  private server: net.Server | null = null;
  private sockets = new Set<net.Socket>();
  private components = new Map<string, MockComponent>();
  private namedControls = new Map<string, QrcControlInfo>();
  private snapshots = new Map<string, Map<number, Record<string, number>>>();
  private changeGroups = new Map<string, MockChangeGroup>();
  private readonly username?: string;
  private readonly password?: string;
  private _port = 0;

  engineStatus: QrcEngineStatus = {
    Platform: "Core 110f",
    State: "Active",
    DesignName: "Boardroom_AV_v2",
    DesignCode: "MOCK-DESIGN-001",
    IsRedundant: false,
    IsEmulator: true,
    Status: { Code: QsysStatusCode.OK, String: "OK" },
  };

  constructor(options: MockCoreOptions = {}) {
    this.username = options.username;
    this.password = options.password;
    this.seedDefaultDesign(options.injectInitialIssues ?? true);
  }

  get port(): number {
    return this._port;
  }

  private seedDefaultDesign(withIssues: boolean): void {
    // 1. Main Gain component (healthy, with RMS meter)
    this.addComponent("Main_Gain", "gain", [
      {
        Name: "gain",
        Type: "Float",
        Direction: "Read/Write",
        Value: -12,
        String: "-12.0dB",
        Legend: "-12.0 dB",
        Position: 0.7,
        ValueMin: -100,
        ValueMax: 20,
      },
      {
        Name: "mute",
        Type: "Boolean",
        Direction: "Read/Write",
        Value: 0,
        String: "unmuted",
        Position: 0,
      },
      {
        Name: "rms.meter",
        Type: "Float",
        Direction: "Read Only",
        Value: -18,
        String: "-18.0dB",
        Legend: "-18.0 dB",
      },
      {
        Name: "status",
        Type: "Status",
        Direction: "Read Only",
        Value: QsysStatusCode.OK,
        String: "OK",
      },
    ]);

    // 2. Network Amplifier (in Standby if withIssues)
    this.addComponent("Amp_CXQ_4K4", "amplifier_cxq", [
      { Name: "status", Type: "Status", Direction: "Read Only", Value: QsysStatusCode.OK, String: "OK" },
      {
        Name: "standby",
        Type: "Boolean",
        Direction: "Read/Write",
        Value: withIssues ? 1 : 0,
        String: withIssues ? "standby" : "active",
      },
      { Name: "temperature", Type: "Float", Direction: "Read Only", Value: 42, String: "42°C" },
      { Name: "ch1.mute", Type: "Boolean", Direction: "Read/Write", Value: 0, String: "unmuted" },
      { Name: "ch1.clip", Type: "Boolean", Direction: "Read Only", Value: 0, String: "false" },
      {
        Name: "ch1.meter",
        Type: "Float",
        Direction: "Read Only",
        Value: withIssues ? -100 : -16,
        String: withIssues ? "-100.0dB" : "-16.0dB",
      },
    ]);

    // 3. NV-32-H Video Endpoint (Missing if withIssues)
    this.addComponent("NV32H_Table", "nv_32_h", [
      {
        Name: "status",
        Type: "Status",
        Direction: "Read Only",
        Value: withIssues ? QsysStatusCode.Missing : QsysStatusCode.OK,
        String: withIssues ? "Missing - No QDP response (check PoE++)" : "OK",
      },
      {
        Name: "hdmi.in.1.active",
        Type: "Boolean",
        Direction: "Read Only",
        Value: withIssues ? 0 : 1,
        String: withIssues ? "false" : "true",
      },
    ]);

    // 4. Third-party Display Plugin (healthy, supports Reconnect trigger)
    this.addComponent("Display_Sony_BRAVIA", "plugin_sony_bravia", [
      { Name: "status", Type: "Status", Direction: "Read Only", Value: QsysStatusCode.OK, String: "Connected" },
      { Name: "Reconnect", Type: "Trigger", Direction: "Write Only", Value: 0, String: "" },
      { Name: "Power", Type: "Boolean", Direction: "Read/Write", Value: 1, String: "true" },
      {
        Name: "Input",
        Type: "Text",
        Direction: "Read/Write",
        Value: 0,
        String: "HDMI 1",
        Choices: ["HDMI 1", "HDMI 2", "USB-C"],
      },
    ]);

    // Top-level Named Controls
    this.namedControls.set("RoomVolume", {
      Name: "RoomVolume",
      Type: "Float",
      Direction: "Read/Write",
      Value: -15,
      String: "-15.0dB",
      Legend: "-15.0 dB",
      Position: 0.65,
      ValueMin: -100,
      ValueMax: 20,
    });
    this.namedControls.set("SystemMute", {
      Name: "SystemMute",
      Type: "Boolean",
      Direction: "Read/Write",
      Value: 0,
      String: "unmuted",
      Position: 0,
    });
    this.namedControls.set("SystemReset", {
      Name: "SystemReset",
      Type: "Trigger",
      Direction: "Write Only",
      Value: 0,
      String: "",
    });

    if (withIssues) {
      this.engineStatus.Status = {
        Code: QsysStatusCode.Missing,
        String: "Missing - NV32H_Table",
      };
    }
  }

  addComponent(name: string, type: string, controls: QrcControlInfo[]): void {
    const map = new Map<string, QrcControlInfo>();
    for (const c of controls) {
      map.set(c.Name, { ...c });
    }
    this.components.set(name, {
      info: { Name: name, Type: type, Properties: [] },
      controls: map,
    });
  }

  setComponentControlValue(componentName: string, controlName: string, value: number | string | boolean): void {
    const comp = this.components.get(componentName);
    if (!comp) throw new Error(`Unknown component: ${componentName}`);
    const ctrl = comp.controls.get(controlName);
    if (!ctrl) throw new Error(`Unknown control: ${componentName}.${controlName}`);

    if (typeof value === "boolean") {
      ctrl.Value = value ? 1 : 0;
      ctrl.Position = value ? 1 : 0;
      ctrl.String = value ? "true" : "false";
    } else if (typeof value === "number") {
      ctrl.Value = value;
      if (ctrl.ValueMin !== undefined && ctrl.ValueMax !== undefined && ctrl.ValueMax > ctrl.ValueMin) {
        ctrl.Position = Math.max(0, Math.min(1, (value - ctrl.ValueMin) / (ctrl.ValueMax - ctrl.ValueMin)));
      }
      if (controlName === "standby") {
        ctrl.String = value ? "standby" : "active";
        // Simulate amp output meter waking up when standby turns off
        const meter = comp.controls.get("ch1.meter");
        if (meter) {
          meter.Value = value ? -100 : -16;
          meter.String = value ? "-100.0dB" : "-16.0dB";
        }
      } else if (controlName.includes("mute")) {
        ctrl.String = value ? "muted" : "unmuted";
      } else if (controlName === "status") {
        ctrl.String = QSYS_STATUS_LABELS[value] ?? `Code ${value}`;
      } else if (ctrl.Legend !== undefined && /dB$/i.test(ctrl.Legend)) {
        ctrl.String = `${value.toFixed(1)}dB`;
        ctrl.Legend = `${value.toFixed(1)} dB`;
      } else {
        ctrl.String = String(value);
      }
    } else {
      ctrl.String = value;
    }

    // Reactive simulation: pulsing Reconnect on a faulted plugin recovers it to OK
    if (/^reconnect$/i.test(controlName) && (value === 1 || value === true)) {
      const statusCtrl = comp.controls.get("status");
      if (statusCtrl && statusCtrl.Value !== QsysStatusCode.OK) {
        statusCtrl.Value = QsysStatusCode.OK;
        statusCtrl.String = "Connected";
      }
    }

    // Reactive simulation: attenuating a clipping gain below 10 dB clears the clip LED
    if (/(^|[._-])gain$/i.test(controlName) && typeof value === "number" && value <= 10) {
      const clipCtrl = comp.controls.get("clip");
      if (clipCtrl && clipCtrl.Value === 1) {
        clipCtrl.Value = 0;
        clipCtrl.String = "false";
      }
    }

    for (const cg of this.changeGroups.values()) {
      cg.dirty = true;
    }
  }

  setComponentControlPosition(componentName: string, controlName: string, position: number): void {
    const comp = this.components.get(componentName);
    if (!comp) throw new Error(`Unknown component: ${componentName}`);
    const ctrl = comp.controls.get(controlName);
    if (!ctrl) throw new Error(`Unknown control: ${componentName}.${controlName}`);

    const clamped = Math.max(0, Math.min(1, position));
    ctrl.Position = clamped;

    if (ctrl.Type === "Boolean") {
      ctrl.Value = clamped >= 0.5 ? 1 : 0;
      ctrl.String = clamped >= 0.5 ? "true" : "false";
    } else if (ctrl.ValueMin !== undefined && ctrl.ValueMax !== undefined && ctrl.ValueMax > ctrl.ValueMin) {
      const interpolated = Number((ctrl.ValueMin + clamped * (ctrl.ValueMax - ctrl.ValueMin)).toFixed(2));
      ctrl.Value = interpolated;
      if (ctrl.Legend !== undefined && /dB$/i.test(ctrl.Legend)) {
        ctrl.String = `${interpolated.toFixed(1)}dB`;
        ctrl.Legend = `${interpolated.toFixed(1)} dB`;
      } else {
        ctrl.String = String(interpolated);
      }
    }

    for (const cg of this.changeGroups.values()) {
      cg.dirty = true;
    }
  }

  async start(port = 0, host = "127.0.0.1"): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this.handleConnection(socket));
      this.server = server;
      server.once("error", reject);
      server.listen(port, host, () => {
        const addr = server.address();
        this._port = typeof addr === "object" && addr ? addr.port : port;
        resolve(this._port);
      });
    });
  }

  async stop(): Promise<void> {
    for (const sock of this.sockets) {
      sock.destroy();
    }
    this.sockets.clear();
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
  }

  private handleConnection(socket: net.Socket): void {
    this.sockets.add(socket);
    let authed = !this.username;
    let buf = Buffer.alloc(0);

    // Send unsolicited EngineStatus on connect (just like a real Q-SYS Core!)
    this.sendFrame(socket, {
      jsonrpc: "2.0",
      method: "EngineStatus",
      params: this.engineStatus,
    });

    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      let idx = buf.indexOf(0x00);
      while (idx !== -1) {
        const raw = buf.subarray(0, idx).toString("utf8").trim();
        buf = buf.subarray(idx + 1);
        if (raw) {
          this.handleMessage(socket, raw, () => authed, (v) => { authed = v; });
        }
        idx = buf.indexOf(0x00);
      }
    });

    socket.on("close", () => {
      this.sockets.delete(socket);
    });
  }

  private sendFrame(socket: net.Socket, payload: unknown): void {
    if (!socket.destroyed) {
      socket.write(`${JSON.stringify(payload)}\0`, "utf8");
    }
  }

  private handleMessage(
    socket: net.Socket,
    raw: string,
    isAuthed: () => boolean,
    setAuthed: (v: boolean) => void
  ): void {
    let req: QrcJsonRpcRequest;
    try {
      req = JSON.parse(raw) as QrcJsonRpcRequest;
    } catch {
      this.sendFrame(socket, {
        jsonrpc: "2.0",
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    const reply = (result: unknown) =>
      this.sendFrame(socket, { jsonrpc: "2.0", id: req.id, result });
    const fail = (code: number, message: string) =>
      this.sendFrame(socket, { jsonrpc: "2.0", id: req.id, error: { code, message } });

    if (req.method === "Logon") {
      const p = req.params as { User?: string; Password?: string };
      if (!this.username || (p.User === this.username && p.Password === (this.password ?? ""))) {
        setAuthed(true);
        return reply(true);
      }
      return fail(10, "Logon failed");
    }

    if (!isAuthed()) {
      return fail(10, "Logon required");
    }

    try {
      switch (req.method) {
        case "NoOp":
          return reply(true);

        case "StatusGet":
          return reply(this.engineStatus);

        case "Component.GetComponents":
          return reply([...this.components.values()].map((c) => c.info));

        case "Component.GetControls": {
          const p = req.params as { Name: string };
          const comp = this.components.get(p.Name);
          if (!comp) return fail(3, `Component "${p.Name}" not found`);
          return reply({ Name: p.Name, Controls: [...comp.controls.values()] });
        }

        case "Component.Get": {
          const p = req.params as { Name: string; Controls: Array<{ Name: string }> };
          const comp = this.components.get(p.Name);
          if (!comp) return fail(3, `Component "${p.Name}" not found`);
          const out = p.Controls.map((c) => {
            const found = comp.controls.get(c.Name);
            if (!found) throw new Error(`Control "${c.Name}" not found in "${p.Name}"`);
            return found;
          });
          return reply({ Name: p.Name, Controls: out });
        }

        case "Component.Set": {
          const p = req.params as {
            Name: string;
            ResponseValues?: boolean;
            Controls: Array<{
              Name: string;
              Value?: number | string | boolean;
              Position?: number;
            }>;
          };
          const comp = this.components.get(p.Name);
          if (!comp) return fail(3, `Component "${p.Name}" not found`);

          for (const c of p.Controls) {
            if (c.Value !== undefined) {
              this.setComponentControlValue(p.Name, c.Name, c.Value);
            }
            if (c.Position !== undefined) {
              this.setComponentControlPosition(p.Name, c.Name, c.Position);
            }
          }

          if (p.ResponseValues === true) {
            const out = p.Controls.map((c) => {
              const found = comp.controls.get(c.Name);
              if (!found) throw new Error(`Control "${c.Name}" not found in "${p.Name}"`);
              return { ...found };
            });
            return reply({ Name: p.Name, Controls: out });
          }

          return reply(true);
        }

        case "Control.Get": {
          const names = req.params as string[];
          const out = names.map((n) => {
            const found = this.namedControls.get(n);
            if (!found) throw new Error(`Named Control "${n}" not found`);
            return found;
          });
          return reply(out);
        }

        case "Control.Set": {
          const p = req.params as { Name: string; Value: number | string | boolean };
          const found = this.namedControls.get(p.Name);
          if (!found) return fail(3, `Named Control "${p.Name}" not found`);
          if (typeof p.Value === "number") {
            found.Value = p.Value;
            found.String = `${p.Value}`;
            if (found.ValueMin !== undefined && found.ValueMax !== undefined && found.ValueMax > found.ValueMin) {
              found.Position = Math.max(0, Math.min(1, (p.Value - found.ValueMin) / (found.ValueMax - found.ValueMin)));
            }
            if (found.Legend !== undefined && /dB$/i.test(found.Legend)) {
              found.String = `${p.Value.toFixed(1)}dB`;
              found.Legend = `${p.Value.toFixed(1)} dB`;
            }
          } else if (typeof p.Value === "boolean") {
            found.Value = p.Value ? 1 : 0;
            found.Position = p.Value ? 1 : 0;
            found.String = p.Value ? "true" : "false";
          } else {
            found.String = p.Value;
          }
          for (const cg of this.changeGroups.values()) cg.dirty = true;
          return reply(found);
        }

        case "Snapshot.Save": {
          const p = req.params as { Name: string; Bank: number };
          const state: Record<string, number> = {};
          for (const [k, v] of this.namedControls) {
            if (typeof v.Value === "number") state[k] = v.Value;
          }
          if (!this.snapshots.has(p.Name)) this.snapshots.set(p.Name, new Map());
          this.snapshots.get(p.Name)!.set(p.Bank, state);
          return reply(true);
        }

        case "Snapshot.Load": {
          const p = req.params as { Name: string; Bank: number };
          const bank = this.snapshots.get(p.Name)?.get(p.Bank);
          if (bank) {
            for (const [k, v] of Object.entries(bank)) {
              const ctrl = this.namedControls.get(k);
              if (ctrl) {
                ctrl.Value = v;
                ctrl.String = String(v);
              }
            }
          }
          return reply(true);
        }

        case "ChangeGroup.AddControl": {
          const p = req.params as { Id: string; Controls: string[] };
          const cg = this.getOrCreateCg(p.Id);
          for (const c of p.Controls) cg.controls.add(c);
          cg.dirty = true;
          return reply({ Id: p.Id, Controls: [...cg.controls] });
        }

        case "ChangeGroup.AddComponentControl": {
          const p = req.params as {
            Id: string;
            Component: { Name: string; Controls: Array<{ Name: string }> };
          };
          const cg = this.getOrCreateCg(p.Id);
          for (const c of p.Component.Controls) {
            cg.componentControls.push({ component: p.Component.Name, control: c.Name });
          }
          cg.dirty = true;
          return reply({ Id: p.Id });
        }

        case "ChangeGroup.Poll": {
          const p = req.params as { Id: string };
          const cg = this.changeGroups.get(p.Id);
          if (!cg) return fail(5, `ChangeGroup "${p.Id}" not found`);
          const changes: Array<Record<string, unknown>> = [];
          const pickFields = (ctrl: QrcControlInfo): Record<string, unknown> => {
            const entry: Record<string, unknown> = {
              Name: ctrl.Name,
              Value: ctrl.Value,
              String: ctrl.String,
            };
            const optionalKeys = [
              "Position",
              "Legend",
              "Choices",
              "Values",
              "Strings",
              "Positions",
              "Disabled",
              "Invisible",
              "Indeterminate",
              "Color",
              "CssClass",
            ] as const;
            for (const key of optionalKeys) {
              if (ctrl[key] !== undefined) {
                entry[key] = ctrl[key];
              }
            }
            return entry;
          };
          if (cg.dirty) {
            for (const name of cg.controls) {
              const ctrl = this.namedControls.get(name);
              if (ctrl) changes.push(pickFields(ctrl));
            }
            for (const ref of cg.componentControls) {
              const ctrl = this.components.get(ref.component)?.controls.get(ref.control);
              if (ctrl) {
                changes.push({
                  Component: ref.component,
                  ...pickFields(ctrl),
                });
              }
            }
            cg.dirty = false;
          }
          return reply({ Id: p.Id, Changes: changes });
        }

        case "ChangeGroup.Clear": {
          const p = req.params as { Id: string };
          const cg = this.changeGroups.get(p.Id);
          if (cg) {
            cg.controls.clear();
            cg.componentControls = [];
          }
          return reply(true);
        }

        case "ChangeGroup.Destroy": {
          const p = req.params as { Id: string };
          this.changeGroups.delete(p.Id);
          return reply(true);
        }

        case "PA.GetConfig":
          return reply({
            Priorities: [
              { Priority: 1, Name: "Emergency" },
              { Priority: 2, Name: "Live Critical" },
              { Priority: 3, Name: "Announcement" },
              { Priority: 4, Name: "BGM" },
            ],
            Tags: ["Public", "AllCall", "Patio"],
            Zones: [
              { Zone: 1, Name: "Lobby" },
              { Zone: 2, Name: "Patio" },
              { Zone: 3, Name: "Boardroom" },
            ],
          });

        case "PA.PageSubmit": {
          const p = req.params as {
            Mode?: string;
            Station?: number;
            Message?: string;
            Zones?: Array<number | string>;
            ZoneTags?: string[];
            Priority?: number;
            Start?: boolean;
          };
          const mode = p.Mode ?? "message";
          if ((!p.Zones || p.Zones.length === 0) && (!p.ZoneTags || p.ZoneTags.length === 0)) {
            return fail(1, "Bad Parameters: Zones or ZoneTags required");
          }
          if (mode === "message" && (!p.Message || !p.Message.trim())) {
            return fail(1, "Bad Parameters: Message required for Mode=message");
          }
          if (mode !== "message" && (typeof p.Station !== "number" || p.Station < 1)) {
            return fail(1, `Bad Parameters: Station required for Mode=${mode}`);
          }
          const pageId = this.nextPageId++;
          this.activePages.set(pageId, {
            mode,
            started: p.Start !== false,
            priority: p.Priority ?? 3,
          });
          return reply({ PageID: pageId, CommandID: pageId + 1000 });
        }

        case "PA.PageStart": {
          const p = req.params as { PageID: number };
          const page = this.activePages.get(p.PageID);
          if (!page) return fail(3, `PageID ${p.PageID} not found`);
          page.started = true;
          return reply(true);
        }

        case "PA.PageStop": {
          const p = req.params as { PageID: number };
          const page = this.activePages.get(p.PageID);
          if (!page) return fail(3, `PageID ${p.PageID} not found`);
          page.started = false;
          return reply(true);
        }

        case "PA.PageCancel": {
          const p = req.params as { PageID: number };
          if (!this.activePages.has(p.PageID)) return fail(3, `PageID ${p.PageID} not found`);
          this.activePages.delete(p.PageID);
          return reply(true);
        }

        case "PA.ZoneStatusConfigure": {
          const p = req.params as { Enabled: boolean };
          return reply({ Enabled: Boolean(p.Enabled) });
        }

        default:
          return fail(-32601, `Method not found: ${req.method}`);
      }
    } catch (err) {
      return fail(3, (err as Error).message);
    }
  }

  private nextPageId = 101;
  private activePages = new Map<number, { mode: string; started: boolean; priority: number }>();

  private getOrCreateCg(id: string): MockChangeGroup {
    let cg = this.changeGroups.get(id);
    if (!cg) {
      cg = { controls: new Set(), componentControls: [], dirty: true };
      this.changeGroups.set(id, cg);
    }
    return cg;
  }
}
