import net from "node:net";
import { EventEmitter } from "node:events";
import type {
  QrcChangeGroupPollResult,
  QrcComponentControlsResult,
  QrcComponentGetResult,
  QrcComponentInfo,
  QrcComponentSetControl,
  QrcComponentSetResult,
  QrcControlValue,
  QrcEngineStatus,
  QrcJsonRpcRequest,
  QrcJsonRpcResponse,
  QrcTriggerResult,
  StatusHistoryEntry,
} from "./types.js";

export interface QrcClientOptions {
  host: string;
  port?: number;
  username?: string;
  password?: string;
  requestTimeoutMs?: number;
  keepAliveIntervalMs?: number;
  maxHistory?: number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

/**
 * Pure wire-protocol client for Q-SYS Remote Control Protocol (QRC).
 * Speaks null-terminated JSON-RPC 2.0 over TCP (default port 1710).
 */
export class QrcClient extends EventEmitter {
  readonly host: string;
  readonly port: number;
  private readonly username?: string;
  private readonly password?: string;
  private readonly requestTimeoutMs: number;
  private readonly keepAliveIntervalMs: number;
  private readonly maxHistory: number;

  private socket: net.Socket | null = null;
  private connected = false;
  private connecting: Promise<QrcEngineStatus> | null = null;
  private nextId = 1;
  private rxBuffer = Buffer.alloc(0);
  private framesReceived = 0;
  private pending = new Map<number, PendingRequest>();
  private keepAliveTimer: NodeJS.Timeout | null = null;
  private _lastEngineStatus: QrcEngineStatus | null = null;
  private _statusHistory: StatusHistoryEntry[] = [];

  constructor(options: QrcClientOptions) {
    super();
    this.host = options.host;
    this.port = options.port ?? 1710;
    this.username = options.username;
    this.password = options.password;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    // Q-SYS closes idle QRC sockets after 60s; default keep-alive is 30s.
    this.keepAliveIntervalMs = options.keepAliveIntervalMs ?? 30_000;
    this.maxHistory = options.maxHistory ?? 50;
  }

  get isConnected(): boolean {
    return this.connected && this.socket !== null && !this.socket.destroyed;
  }

  get lastEngineStatus(): QrcEngineStatus | null {
    return this._lastEngineStatus;
  }

  get statusHistory(): StatusHistoryEntry[] {
    return [...this._statusHistory];
  }

  /** Resolves once the Core has accepted the logon and answered. Until then `isConnected` is false. */
  async connect(): Promise<QrcEngineStatus | null> {
    if (this.isConnected) {
      return this._lastEngineStatus;
    }
    // Two callers at once share one attempt, so neither replaces the other's socket.
    if (!this.connecting) {
      const attempt = this.open().finally(() => {
        if (this.connecting === attempt) this.connecting = null;
      });
      this.connecting = attempt;
    }
    return this.connecting;
  }

  private async open(): Promise<QrcEngineStatus> {
    const socket = net.createConnection({ host: this.host, port: this.port });
    this.socket = socket;

    await new Promise<void>((resolve, reject) => {
      const fail = (message: string) => {
        // Left running, this timer would later drop the socket of a newer attempt.
        clearTimeout(connectTimer);
        socket.destroy();
        if (this.socket === socket) this.socket = null;
        reject(new Error(message));
      };
      const onConnectError = (err: Error) =>
        fail(`Failed to connect to Q-SYS Core at ${this.host}:${this.port}: ${err.message}`);
      const onEarlyClose = () => fail(`Connection to ${this.host}:${this.port} was closed before it was ready`);
      const connectTimer = setTimeout(
        () => fail(`Connection timed out after ${this.requestTimeoutMs}ms (${this.host}:${this.port})`),
        this.requestTimeoutMs
      );

      // Stays on after a failure, so a late error on a dead socket is never uncaught.
      socket.on("error", onConnectError);
      socket.once("close", onEarlyClose);
      socket.once("connect", () => {
        if (this.socket !== socket) return onEarlyClose(); // disconnect() was called meanwhile
        clearTimeout(connectTimer);
        this.rxBuffer = Buffer.alloc(0);
        this.attachSocketListeners(socket);
        socket.removeListener("error", onConnectError);
        socket.removeListener("close", onEarlyClose);
        resolve();
      });
    });

    try {
      if (this.username) {
        await this.transmit(socket, "Logon", { User: this.username, Password: this.password ?? "" });
      }
      const status = await this.transmit<QrcEngineStatus>(socket, "StatusGet", 0);
      if (this.socket !== socket) throw new Error("QRC client disconnected");
      this.connected = true;
      this.startKeepAlive();
      this.recordEngineStatus(status);
      return status;
    } catch (err) {
      if (this.socket === socket) await this.disconnect();
      throw err;
    }
  }

  async disconnect(): Promise<void> {
    this.stopKeepAlive();
    this.connected = false;
    this.connecting = null;
    this.rejectAllPending(new Error("QRC client disconnected"));
    if (this.socket) {
      const sock = this.socket;
      this.socket = null;
      await new Promise<void>((resolve) => {
        sock.once("close", () => resolve());
        sock.end();
        setTimeout(() => {
          if (!sock.destroyed) sock.destroy();
          resolve();
        }, 500);
      });
    }
  }

  private attachSocketListeners(socket: net.Socket): void {
    // Anything from a socket that was replaced or closed on purpose is ignored.
    socket.on("data", (chunk: Buffer) => {
      if (this.socket !== socket) return;
      this.rxBuffer = Buffer.concat([this.rxBuffer, chunk]);
      this.drainBuffer();
    });

    socket.on("error", (err: Error) => {
      if (this.socket !== socket) return;
      this.emit("error", err);
    });

    socket.on("close", () => {
      // A newer connection may already have replaced this one.
      if (this.socket !== null && this.socket !== socket) return;
      this.stopKeepAlive();
      this.connected = false;
      this.socket = null;
      this.rejectAllPending(new Error(`QRC connection to ${this.host}:${this.port} closed`));
      this.emit("close");
    });
  }

  private drainBuffer(): void {
    let nullIdx = this.rxBuffer.indexOf(0x00);
    while (nullIdx !== -1) {
      const frame = this.rxBuffer.subarray(0, nullIdx).toString("utf8").trim();
      this.rxBuffer = this.rxBuffer.subarray(nullIdx + 1);
      if (frame.length > 0) {
        this.handleFrame(frame);
      }
      nullIdx = this.rxBuffer.indexOf(0x00);
    }
  }

  private handleFrame(frame: string): void {
    this.framesReceived++;
    let msg: QrcJsonRpcResponse;
    try {
      msg = JSON.parse(frame) as QrcJsonRpcResponse;
    } catch (err) {
      this.emit("protocolError", new Error(`Invalid JSON frame from Q-SYS Core: ${(err as Error).message}`));
      return;
    }

    // Unsolicited server notification (e.g. EngineStatus)
    if (msg.method && msg.id === undefined) {
      if (msg.method === "EngineStatus" && msg.params && typeof msg.params === "object") {
        this.recordEngineStatus(msg.params as QrcEngineStatus);
      }
      this.emit("notification", msg.method, msg.params);
      return;
    }

    if (typeof msg.id === "number") {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(msg.id);

      if (msg.error) {
        entry.reject(
          new Error(`QRC ${entry.method} failed (${msg.error.code}): ${msg.error.message}`)
        );
      } else {
        entry.resolve(msg.result);
      }
    }
  }

  private recordEngineStatus(status: QrcEngineStatus): void {
    this._lastEngineStatus = status;
    this._statusHistory.push({
      timestamp: new Date().toISOString(),
      status,
    });
    if (this._statusHistory.length > this.maxHistory) {
      this._statusHistory.shift();
    }
    this.emit("engineStatus", status);
  }

  private startKeepAlive(): void {
    this.stopKeepAlive();
    if (this.keepAliveIntervalMs <= 0) return;
    this.keepAliveTimer = setInterval(() => {
      if (!this.isConnected) return;
      const socket = this.socket;
      const before = this.framesReceived;
      this.noOp().catch(() => {
        // A Core that lost power never closes the socket. If nothing at all came back, drop it
        // so the close event fires now instead of when TCP gives up many minutes later.
        if (this.socket === socket && this.framesReceived === before) socket?.destroy();
      });
    }, this.keepAliveIntervalMs);
    this.keepAliveTimer.unref();
  }

  private stopKeepAlive(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  async send<T = unknown>(method: string, params: unknown = 0): Promise<T> {
    if (!this.isConnected || !this.socket) {
      throw new Error(`Not connected to Q-SYS Core (${this.host}:${this.port})`);
    }
    return this.transmit<T>(this.socket, method, params);
  }

  /** Sends on one socket. Only `open()` calls this directly, before the connection is ready for others. */
  private transmit<T = unknown>(socket: net.Socket, method: string, params: unknown): Promise<T> {
    const id = this.nextId++;
    const payload: QrcJsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      params,
    };

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`QRC ${method} timed out after ${this.requestTimeoutMs}ms`));
      }, this.requestTimeoutMs);

      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        method,
      });

      const wire = `${JSON.stringify(payload)}\0`;
      socket.write(wire, "utf8", (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(new Error(`Failed to send QRC ${method}: ${err.message}`));
        }
      });
    });
  }

  // --- Standard QRC Methods ---

  async logon(username: string, password: string): Promise<boolean> {
    return this.send<boolean>("Logon", { User: username, Password: password });
  }

  async noOp(): Promise<boolean> {
    return this.send<boolean>("NoOp", {});
  }

  async getStatus(): Promise<QrcEngineStatus> {
    const status = await this.send<QrcEngineStatus>("StatusGet", 0);
    this.recordEngineStatus(status);
    return status;
  }

  async getComponents(): Promise<QrcComponentInfo[]> {
    return this.send<QrcComponentInfo[]>("Component.GetComponents", "test");
  }

  async getComponentControls(name: string): Promise<QrcComponentControlsResult> {
    return this.send<QrcComponentControlsResult>("Component.GetControls", { Name: name });
  }

  async getComponentValues(name: string, controlNames: string[]): Promise<QrcComponentGetResult> {
    return this.send<QrcComponentGetResult>("Component.Get", {
      Name: name,
      Controls: controlNames.map((Name) => ({ Name })),
    });
  }

  async setComponentValues(
    name: string,
    controls: QrcComponentSetControl[]
  ): Promise<boolean>;
  async setComponentValues(
    name: string,
    controls: QrcComponentSetControl[],
    options: { responseValues: true }
  ): Promise<QrcComponentSetResult>;
  async setComponentValues(
    name: string,
    controls: QrcComponentSetControl[],
    options?: { responseValues?: boolean }
  ): Promise<QrcComponentSetResult>;
  async setComponentValues(
    name: string,
    controls: QrcComponentSetControl[],
    options?: { responseValues?: boolean }
  ): Promise<QrcComponentSetResult> {
    const params: Record<string, unknown> = {
      Name: name,
      Controls: controls,
    };
    if (options?.responseValues) {
      params.ResponseValues = true;
    }
    return this.send<QrcComponentSetResult>("Component.Set", params);
  }

  async triggerComponentControl(
    componentName: string,
    controlName: string,
    options?: { pulseMs?: number; responseValues?: boolean }
  ): Promise<QrcTriggerResult<QrcComponentSetResult>> {
    const reqOpts = options?.responseValues ? { responseValues: true as const } : undefined;
    const pressResult = reqOpts
      ? await this.setComponentValues(componentName, [{ Name: controlName, Value: 1 }], reqOpts)
      : await this.setComponentValues(componentName, [{ Name: controlName, Value: 1 }]);

    if (!options?.pulseMs || options.pulseMs <= 0) {
      return { pressResult, released: true };
    }

    let released = false;
    let releaseResult: QrcComponentSetResult | undefined;
    let releaseError: string | undefined;

    const releaseWrite = () =>
      reqOpts
        ? this.setComponentValues(componentName, [{ Name: controlName, Value: 0 }], reqOpts)
        : this.setComponentValues(componentName, [{ Name: controlName, Value: 0 }]);

    try {
      await new Promise((resolve) => setTimeout(resolve, options.pulseMs));
    } finally {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          releaseResult = await releaseWrite();
          released = true;
          releaseError = undefined;
          break;
        } catch (err) {
          releaseError = (err as Error).message ?? String(err);
        }
      }
    }

    return { pressResult, releaseResult, released, releaseError };
  }

  async getNamedControls(names: string[]): Promise<QrcControlValue[]> {
    return this.send<QrcControlValue[]>("Control.Get", names);
  }

  async setNamedControl(
    name: string,
    value: number | string | boolean,
    ramp?: number
  ): Promise<QrcControlValue> {
    const params: Record<string, unknown> = { Name: name, Value: value };
    if (ramp !== undefined) params.Ramp = ramp;
    return this.send<QrcControlValue>("Control.Set", params);
  }

  async triggerNamedControl(
    name: string,
    options?: { pulseMs?: number }
  ): Promise<QrcTriggerResult<QrcControlValue>> {
    const pressResult = await this.setNamedControl(name, 1);
    if (!options?.pulseMs || options.pulseMs <= 0) {
      return { pressResult, released: true };
    }

    let released = false;
    let releaseResult: QrcControlValue | undefined;
    let releaseError: string | undefined;

    try {
      await new Promise((resolve) => setTimeout(resolve, options.pulseMs));
    } finally {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          releaseResult = await this.setNamedControl(name, 0);
          released = true;
          releaseError = undefined;
          break;
        } catch (err) {
          releaseError = (err as Error).message ?? String(err);
        }
      }
    }

    return { pressResult, releaseResult, released, releaseError };
  }

  async loadSnapshot(name: string, bank: number, ramp?: number): Promise<boolean> {
    const params: Record<string, unknown> = { Name: name, Bank: bank };
    if (ramp !== undefined) params.Ramp = ramp;
    return this.send<boolean>("Snapshot.Load", params);
  }

  async saveSnapshot(name: string, bank: number): Promise<boolean> {
    return this.send<boolean>("Snapshot.Save", { Name: name, Bank: bank });
  }

  // --- ChangeGroup Methods ---

  async changeGroupAddControl(id: string, controls: string[]): Promise<unknown> {
    return this.send("ChangeGroup.AddControl", { Id: id, Controls: controls });
  }

  async changeGroupRemoveControl(id: string, controls: string[]): Promise<unknown> {
    return this.send("ChangeGroup.Remove", { Id: id, Controls: controls });
  }

  async changeGroupAddComponentControl(
    id: string,
    componentName: string,
    controlNames: string[]
  ): Promise<unknown> {
    return this.send("ChangeGroup.AddComponentControl", {
      Id: id,
      Component: {
        Name: componentName,
        Controls: controlNames.map((Name) => ({ Name })),
      },
    });
  }

  async changeGroupPoll(id: string): Promise<QrcChangeGroupPollResult> {
    return this.send<QrcChangeGroupPollResult>("ChangeGroup.Poll", { Id: id });
  }

  async changeGroupClear(id: string): Promise<boolean> {
    return this.send<boolean>("ChangeGroup.Clear", { Id: id });
  }

  async changeGroupInvalidate(id: string): Promise<boolean> {
    return this.send<boolean>("ChangeGroup.Invalidate", { Id: id });
  }

  async changeGroupDestroy(id: string): Promise<boolean> {
    return this.send<boolean>("ChangeGroup.Destroy", { Id: id });
  }
}
