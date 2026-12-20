/**
 * Q-SYS Remote Control Protocol (QRC) JSON-RPC 2.0 types.
 * Reference: Q-SYS Help -> External Control APIs -> QRC Commands.
 */

export enum QsysStatusCode {
  OK = 0,
  Compromised = 1,
  Fault = 2,
  NotPresent = 3,
  Missing = 4,
  Initializing = 5,
}

export const QSYS_STATUS_LABELS: Record<number, string> = {
  [QsysStatusCode.OK]: "OK",
  [QsysStatusCode.Compromised]: "Compromised",
  [QsysStatusCode.Fault]: "Fault",
  [QsysStatusCode.NotPresent]: "Not Present",
  [QsysStatusCode.Missing]: "Missing",
  [QsysStatusCode.Initializing]: "Initializing",
};

export interface QrcEngineStatus {
  Platform: string;
  State: "Idle" | "Active" | "Standby" | string;
  DesignName: string;
  DesignCode: string;
  IsRedundant: boolean;
  IsEmulator: boolean;
  Status: {
    Code: number;
    String: string;
  };
}

export interface QrcComponentProperty {
  Name: string;
  Value: string;
  PrettyName?: string;
}

export interface QrcComponentInfo {
  Name: string;
  Type: string;
  Properties: QrcComponentProperty[];
}

export interface QrcControlInfo {
  Name: string;
  Type?: string;
  Direction?: string;
  Value?: number;
  String?: string;
  Legend?: string;
  Position?: number;
  ValueMin?: number;
  ValueMax?: number;
  StringMin?: string;
  StringMax?: string;
  Choices?: string[];
  Values?: number[];
  Strings?: string[];
  Positions?: number[];
  Color?: string;
  Indeterminate?: boolean;
  Invisible?: boolean;
  Disabled?: boolean;
  CssClass?: string;
}

export interface QrcComponentControlsResult {
  Name: string;
  Controls: QrcControlInfo[];
}

export interface QrcControlValue {
  Name: string;
  Value?: number;
  String?: string;
  Legend?: string;
  Position?: number;
  Choices?: string[];
  Values?: number[];
  Strings?: string[];
  Positions?: number[];
  Color?: string;
  Indeterminate?: boolean;
  Invisible?: boolean;
  Disabled?: boolean;
  CssClass?: string;
}

export interface QrcComponentGetResult {
  Name: string;
  Controls: QrcControlValue[];
}

export type QrcComponentSetResult = boolean | QrcComponentGetResult;

export interface QrcTriggerResult<T = unknown> {
  pressResult: T;
  releaseResult?: T;
  /** True when pulseMs === 0 (no release needed) or when the release write (Value: 0) succeeded. */
  released: boolean;
  /** Error message if the release write (and retry) failed, leaving the control potentially latched at 1. */
  releaseError?: string;
}

export interface QrcComponentSetControl {
  Name: string;
  Value?: number | string | boolean;
  Position?: number;
  Ramp?: number;
  Values?: number[];
  Strings?: string[];
  Positions?: number[];
}

export interface QrcChangeGroupChange {
  Component?: string;
  Name: string;
  String?: string;
  Legend?: string;
  Value?: number;
  Position?: number;
  Choices?: string[];
  Values?: number[];
  Strings?: string[];
  Positions?: number[];
  Color?: string;
  Indeterminate?: boolean;
  Invisible?: boolean;
  Disabled?: boolean;
  CssClass?: string;
}

export interface QrcChangeGroupPollResult {
  Id: string;
  Changes: QrcChangeGroupChange[];
}

export interface QrcJsonRpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params: unknown;
}

export interface QrcJsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface QrcJsonRpcResponse {
  jsonrpc: "2.0";
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: QrcJsonRpcError;
}

export interface CoreConfig {
  id: string;
  host: string;
  port?: number;
  username?: string;
  password?: string;
  autoConnect?: boolean;
  readOnly?: boolean;
  /** Optional safety ceiling for gain controls in dB (prevents accidental loud blasts). */
  maxGainDb?: number;
  /** Verify Core Manager HTTPS TLS certificate (default false for Q-SYS self-signed certs). */
  tlsVerify?: boolean;
  /** Optional path to a PEM CA certificate for verifying Core Manager HTTPS certificates. */
  caCertPath?: string;
}

export interface StatusHistoryEntry {
  timestamp: string;
  status: QrcEngineStatus;
}

export interface WriteAuditEntry {
  id: string;
  batchId?: string;
  timestamp: string;
  /** Optional caller identifier, joinable with qsys-support-gateway GatewayAuditEntry.caller. */
  caller?: string;
  /** Optional support ticket ID, joinable with GatewayAuditEntry.ticketId. */
  ticketId?: string;
  coreId: string;
  action:
    | "set_control"
    | "set_component"
    | "trigger_control"
    | "load_snapshot"
    | "save_snapshot"
    | "rollback"
    | "core_manager"
    | "dynamic_device"
    | "protocol_test"
    | "pa_page";
  target: string;
  /** Control or target name, joinable with GatewayAuditEntry.control (defaults to target). */
  control?: string;
  previousValue?: unknown;
  /** Previous value alias, joinable with GatewayAuditEntry.oldValue (defaults to previousValue). */
  oldValue?: unknown;
  newValue: unknown;
  rolledBack?: boolean;
  /** On rollback entries, the audit entry ID that was reverted so rolledBack state survives restarts. */
  rolledBackAuditId?: string;
}
