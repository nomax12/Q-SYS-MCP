import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { QrcClient } from "../qrc/client.js";
import type { QrcControlInfo, QrcEngineStatus } from "../qrc/types.js";

/**
 * Extended control shape covering optional QRWC / QRC fields so this module
 * compiles cleanly both before and after protocol type enrichments land.
 */
export type QrcControlLike = QrcControlInfo & {
  Legend?: string;
  Values?: number[];
  Strings?: string[];
  Positions?: number[];
  Color?: string;
  Indeterminate?: boolean;
  Invisible?: boolean;
  Disabled?: boolean;
  CssClass?: string;
};

export type ControlArchetype =
  | "fader"
  | "knob"
  | "toggle"
  | "momentary"
  | "trigger"
  | "meter"
  | "combo"
  | "text"
  | "status"
  | "array"
  | "readout";

export type ManifestKind = "read" | "write" | "trigger" | "momentary";

export type RecommendedBindMode =
  | "position"
  | "value"
  | "bool"
  | "string"
  | "array"
  | "trigger";

export interface ClassifiedControl {
  name: string;
  type?: string;
  direction?: string;
  archetype: ControlArchetype;
  kind: ManifestKind;
  bindMode: RecommendedBindMode;
  choices?: string[];
  valueMin?: number;
  valueMax?: number;
  stringMin?: string;
  stringMax?: string;
  hasPosition: boolean;
  arrayLength?: number;
  notes: string[];
  uiState?: {
    disabled?: boolean;
    invisible?: boolean;
    indeterminate?: boolean;
    color?: string;
    cssClass?: string;
  };
}

export interface ManifestEntry {
  kind: ManifestKind;
  archetype: ControlArchetype;
  bindMode: RecommendedBindMode;
  coreComponent: string;
  coreControl: string;
  note: string;
}

export interface ManifestInputEntry {
  kind?: ManifestKind;
  archetype?: string;
  bindMode?: RecommendedBindMode;
  coreComponent: string | null;
  coreControl: string | null;
  note?: string;
}

export interface ControlMapComponent {
  name: string;
  type: string;
  controlCount: number;
  controls: ClassifiedControl[];
}

export interface ControlMapExport {
  coreId: string;
  timestamp: string;
  engineStatus: {
    platform?: string;
    designName?: string;
    designCode?: string;
    state?: string;
    isRedundant?: boolean;
    isEmulator?: boolean;
  } | null;
  summary: {
    totalScriptableComponents: number;
    exportedComponents: number;
    exportedControls: number;
  };
  components?: ControlMapComponent[];
  manifest?: Record<string, ManifestEntry>;
  warnings: string[];
}

export interface ManifestEntryValidation {
  logicalId: string;
  status: "valid" | "warning" | "error" | "unbound";
  coreComponent: string | null;
  coreControl: string | null;
  issues: Array<{
    code:
      | "unbound"
      | "component_not_found"
      | "control_not_found"
      | "direction_mismatch"
      | "type_mismatch"
      | "taper_bind_recommendation";
    severity: "error" | "warning";
    message: string;
    suggestion?: string;
  }>;
  discovered?: ClassifiedControl;
}

export interface ManifestValidationReport {
  coreId: string;
  timestamp: string;
  valid: boolean;
  isEmulator: boolean;
  summary: {
    totalEntries: number;
    validEntries: number;
    unboundEntries: number;
    errors: number;
    warnings: number;
  };
  entries: ManifestEntryValidation[];
  warnings: string[];
}

export interface QrwcWsProbeOptions {
  host: string;
  port?: number;
  scheme?: "ws" | "wss";
  path?: string;
  allowSelfSignedTls?: boolean;
  timeoutMs?: number;
}

export interface QrwcWsProbeResult {
  reachable: boolean;
  upgraded: boolean;
  url: string;
  scheme: "ws" | "wss";
  port: number;
  path: string;
  statusCode?: number;
  tlsError: boolean;
  timedOut: boolean;
  latencyMs: number;
  error?: string;
}

export interface QrwcPreflightOptions {
  requiredComponents?: string[];
  probeWebSocket?: boolean;
  wsScheme?: "ws" | "wss";
  wsPort?: number;
  wsPath?: string;
  allowSelfSignedTls?: boolean;
  timeoutMs?: number;
}

export interface QrwcPreflightCheck {
  name: "engine_status" | "script_access" | "qrwc_websocket";
  status: "pass" | "warn" | "fail" | "skipped";
  detail: string;
  remediation?: string;
}

export interface QrwcPreflightReport {
  coreId: string;
  host: string;
  timestamp: string;
  verdict: "READY" | "READY_FOR_DEV_ONLY" | "NOT_READY";
  engineStatus: QrcEngineStatus | null;
  scriptableComponentCount: number;
  missingComponents: Array<{ name: string; suggestion?: string }>;
  wsProbe: QrwcWsProbeResult | null;
  checks: QrwcPreflightCheck[];
  notes: string[];
}

const TLS_ERROR_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "CERT_HAS_EXPIRED",
]);

function isReadOnlyDirection(direction?: string): boolean {
  return /^\s*read\s*only\s*$/i.test(direction ?? "");
}

function isWriteOnlyDirection(direction?: string): boolean {
  return /^\s*write\s*only\s*$/i.test(direction ?? "");
}

function sanitizeSlug(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "_")
      .replace(/^[._-]+|[._-]+$/g, "") || "item"
  );
}

/**
 * Generates a deterministic, framework-agnostic dotted logical ID from a Q-SYS
 * Component Code Name and Control Name (e.g. "Main_Gain" + "gain" -> "main_gain.gain").
 */
export function toLogicalId(componentName: string, controlName: string): string {
  return `${sanitizeSlug(componentName)}.${sanitizeSlug(controlName)}`;
}

/**
 * Classifies a Q-SYS control returned by Component.GetControls into a UI archetype,
 * manifest kind, and recommended binding mode.
 */
export function classifyControl(
  control: QrcControlLike,
  componentType?: string
): ClassifiedControl {
  const name = control.Name;
  const typeLower = (control.Type ?? "").trim().toLowerCase();
  const readOnly = isReadOnlyDirection(control.Direction);
  const writeOnly = isWriteOnlyDirection(control.Direction);
  const hasPosition = control.Position !== undefined;
  const notes: string[] = [];

  const uiState: ClassifiedControl["uiState"] = {};
  if (control.Disabled !== undefined) uiState.disabled = control.Disabled;
  if (control.Invisible !== undefined) uiState.invisible = control.Invisible;
  if (control.Indeterminate !== undefined) uiState.indeterminate = control.Indeterminate;
  if (control.Color !== undefined) uiState.color = control.Color;
  if (control.CssClass !== undefined) uiState.cssClass = control.CssClass;
  const hasUiState = Object.keys(uiState).length > 0;

  let archetype: ControlArchetype;
  let kind: ManifestKind;
  let bindMode: RecommendedBindMode;
  let arrayLength: number | undefined;

  const arrayLen = Math.max(
    control.Values?.length ?? 0,
    control.Strings?.length ?? 0,
    control.Positions?.length ?? 0
  );

  const isExplicitlyWritable =
    typeof control.Direction === "string" && /write/i.test(control.Direction);
  const isCameraOrPtz = Boolean(
    componentType && /(camera|ptz|onvif|nc[-_]?[0-9]|lens)/i.test(componentType)
  );

  if (arrayLen > 0) {
    archetype = "array";
    kind = readOnly ? "read" : "write";
    bindMode = "array";
    arrayLength = arrayLen;
    notes.push("Array control — bind Values/Strings/Positions directly for spectra or curves.");
  } else if (typeLower === "status" || /(^|[._\s-])status$/i.test(name)) {
    archetype = "status";
    kind = "read";
    bindMode = "value";
    notes.push(
      "Q-SYS Status control — Value codes: 0=OK, 1=Compromised, 2=Fault, 3=Not Present, 4=Missing, 5=Initializing; render String/Legend."
    );
  } else if (
    typeLower === "trigger" ||
    (writeOnly &&
      /(trigger|load|save|reset|reconnect|recall|pulse|reboot|clear|home)/i.test(name))
  ) {
    archetype = "trigger";
    kind = "trigger";
    bindMode = "trigger";
    notes.push("Trigger control — fire via trigger pulse (write 1/true, or ~100ms pulse where momentary).");
  } else if (Array.isArray(control.Choices) && control.Choices.length > 0) {
    archetype = "combo";
    kind = readOnly ? "read" : "write";
    bindMode = "string";
    notes.push("Selector / combo control — render Choices[] and write selected String.");
  } else if (
    (!isExplicitlyWritable &&
      /(^|[._-])(meter|peak|rms|vu|gain[._-]?reduction)([._-]|$)/i.test(name)) ||
    (readOnly && /(^|[._-])gr([._-]|$)/i.test(name)) ||
    (readOnly &&
      typeLower === "float" &&
      /\bdB(FS)?\s*$/i.test(`${control.String ?? ""} ${control.Legend ?? ""}`.trim()))
  ) {
    archetype = "meter";
    kind = "read";
    bindMode = "value";
    notes.push(
      "Meter readout — treat polled values as targets and animate client-side with requestAnimationFrame ballistics."
    );
  } else if (
    readOnly &&
    (typeLower === "float" ||
      typeLower === "integer" ||
      typeLower === "time" ||
      (typeof control.Value === "number" &&
        typeLower !== "boolean" &&
        typeLower !== "bool" &&
        typeLower !== "text" &&
        typeLower !== "string"))
  ) {
    archetype = "readout";
    kind = "read";
    bindMode = "value";
    notes.push("Read-only numeric readout — prefer Legend/String for formatted display.");
  } else if (typeLower === "boolean" || typeLower === "bool") {
    if (readOnly) {
      archetype = "readout";
      kind = "read";
      bindMode = "bool";
      notes.push("Read-only boolean indicator (Bool = Value >= 0.5).");
    } else if (
      /(^|[._-])(pan|tilt|zoom)[._-]/i.test(name) ||
      /^focus[._-](near|far)$/i.test(name) ||
      /[._-](up|down|left|right|hold|jog|nudge)$/i.test(name) ||
      (isCameraOrPtz && /[._-](in|out)$/i.test(name))
    ) {
      archetype = "momentary";
      kind = "momentary";
      bindMode = "bool";
      notes.push(
        "Momentary press-and-hold control — write true on pointerdown and false on both pointerup and pointerout."
      );
    } else {
      archetype = "toggle";
      kind = "write";
      bindMode = "bool";
      notes.push("Latching boolean toggle — bind bool (Value >= 0.5) and toggle !bool.");
    }
  } else if (
    typeLower === "float" ||
    typeLower === "integer" ||
    typeLower === "time" ||
    (!typeLower && typeof control.Value === "number")
  ) {
    const isGainLikeName =
      /(^|[._-])(gain|fader|volume|level|trim|attenuation|crosspoint)([._-]|$)/i.test(name);
    const isDbString = /\bdB(FS)?\s*$/i.test(
      `${control.String ?? ""} ${control.Legend ?? ""}`.trim()
    );
    const isGainRange =
      control.ValueMin !== undefined &&
      control.ValueMax !== undefined &&
      control.ValueMin <= -60 &&
      control.ValueMax <= 30;

    if (isGainLikeName || isDbString || isGainRange) {
      archetype = "fader";
      kind = "write";
      bindMode = "position";
      notes.push(
        "Tapered level/fader control — bind Position (0..1) so the Core applies the dB taper, and display Legend/String."
      );
    } else {
      archetype = "knob";
      kind = "write";
      bindMode = hasPosition ? "position" : "value";
      notes.push(
        hasPosition
          ? "Numeric parameter — Position (0..1) available; display Legend/String."
          : "Linear numeric control — bind Value within [ValueMin, ValueMax]."
      );
    }
  } else if (
    /^jpeg\.data$/i.test(name) ||
    (componentType !== undefined && /camera|ptz|video/i.test(componentType) && /jpeg/i.test(name))
  ) {
    archetype = "readout";
    kind = "read";
    bindMode = "string";
    notes.push(
      "Camera preview payload (~1 fps JPEG JSON) — exclude camera previews from general subscriptions to preserve WebSocket bandwidth."
    );
  } else if (readOnly) {
    archetype = "readout";
    kind = "read";
    bindMode = "string";
    notes.push("Read-only text/string readout.");
  } else {
    archetype = "text";
    kind = "write";
    bindMode = "string";
    notes.push("Writable text control — buffer locally and commit on Submit rather than per keystroke.");
  }

  return {
    name,
    type: control.Type,
    direction: control.Direction,
    archetype,
    kind,
    bindMode,
    ...(control.Choices ? { choices: [...control.Choices] } : {}),
    ...(control.ValueMin !== undefined ? { valueMin: control.ValueMin } : {}),
    ...(control.ValueMax !== undefined ? { valueMax: control.ValueMax } : {}),
    ...(control.StringMin !== undefined ? { stringMin: control.StringMin } : {}),
    ...(control.StringMax !== undefined ? { stringMax: control.StringMax } : {}),
    hasPosition,
    ...(arrayLength !== undefined ? { arrayLength } : {}),
    notes,
    ...(hasUiState ? { uiState } : {}),
  };
}

function isCameraPreviewComponent(name: string, type: string): boolean {
  return /camera|ptz|nc[_-]|mediastream_receiver/i.test(type) || /camera|ptz/i.test(name);
}

/**
 * Discovers externally accessible Named Components and classifies their controls
 * into a typed control map and/or starter controls manifest.
 */
export async function exportControlMap(
  client: QrcClient,
  coreId: string,
  options?: {
    nameFilter?: string;
    typeFilter?: string;
    includeReadOnly?: boolean;
    excludeCameras?: boolean;
    format?: "control_map" | "manifest" | "both";
  }
): Promise<ControlMapExport> {
  let engineStatus: QrcEngineStatus | null = client.lastEngineStatus;
  try {
    engineStatus = await client.getStatus();
  } catch {
    // Fall back to last cached status if StatusGet fails transiently
  }

  const allComponents = await client.getComponents();
  const warnings: string[] = [];

  if (engineStatus?.IsEmulator) {
    warnings.push(
      "Core reports IsEmulator=true. QRC/MCP discovery works on Emulation, but runtime QRWC WebSockets require Core hardware or a V-Core."
    );
  }
  if (allComponents.length === 0) {
    warnings.push(
      "Component.GetComponents returned 0 components. Give target components a Code Name and set Script Access to 'External' or 'All' in Q-SYS Designer."
    );
  }

  let filtered = [...allComponents];
  if (options?.nameFilter) {
    const nf = options.nameFilter.toLowerCase();
    filtered = filtered.filter((c) => c.Name.toLowerCase().includes(nf));
  }
  if (options?.typeFilter) {
    const tf = options.typeFilter.toLowerCase();
    filtered = filtered.filter((c) => c.Type.toLowerCase().includes(tf));
  }
  if (options?.excludeCameras) {
    filtered = filtered.filter((c) => !isCameraPreviewComponent(c.Name, c.Type));
  }

  const includeReadOnly = options?.includeReadOnly ?? true;
  const format = options?.format ?? "both";
  const exportedComponents: ControlMapComponent[] = [];
  const manifest: Record<string, ManifestEntry> = {};

  const concurrency = 8;
  for (let i = 0; i < filtered.length; i += concurrency) {
    const batch = filtered.slice(i, i + concurrency);
    const batchResults = await Promise.all(
      batch.map(async (comp) => {
        try {
          const res = await client.getComponentControls(comp.Name);
          return { comp, controls: (res.Controls ?? []) as QrcControlLike[], error: null as string | null };
        } catch (err) {
          return {
            comp,
            controls: [] as QrcControlLike[],
            error: err instanceof Error ? err.message : String(err),
          };
        }
      })
    );

    for (const item of batchResults) {
      if (item.error) {
        warnings.push(`Failed to read controls for "${item.comp.Name}": ${item.error}`);
        continue;
      }

      const classifiedList: ClassifiedControl[] = [];
      for (const rawCtrl of item.controls) {
        if (options?.excludeCameras && /^jpeg\.data$/i.test(rawCtrl.Name)) {
          continue;
        }
        const classified = classifyControl(rawCtrl, item.comp.Type);
        if (!includeReadOnly && classified.kind === "read") {
          continue;
        }
        classifiedList.push(classified);

        if (format === "manifest" || format === "both") {
          const baseId = toLogicalId(item.comp.Name, rawCtrl.Name);
          let uniqueId = baseId;
          let suffix = 2;
          while (Object.prototype.hasOwnProperty.call(manifest, uniqueId)) {
            uniqueId = `${baseId}.${suffix++}`;
          }
          manifest[uniqueId] = {
            kind: classified.kind,
            archetype: classified.archetype,
            bindMode: classified.bindMode,
            coreComponent: item.comp.Name,
            coreControl: rawCtrl.Name,
            note: `${item.comp.Type}: ${rawCtrl.Name} (${classified.archetype}, bind ${classified.bindMode})`,
          };
        }
      }

      exportedComponents.push({
        name: item.comp.Name,
        type: item.comp.Type,
        controlCount: classifiedList.length,
        controls: classifiedList,
      });
    }
  }

  const exportedControls = exportedComponents.reduce((sum, c) => sum + c.controlCount, 0);

  return {
    coreId,
    timestamp: new Date().toISOString(),
    engineStatus: engineStatus
      ? {
          platform: engineStatus.Platform,
          designName: engineStatus.DesignName,
          designCode: engineStatus.DesignCode,
          state: engineStatus.State,
          isRedundant: engineStatus.IsRedundant,
          isEmulator: engineStatus.IsEmulator,
        }
      : null,
    summary: {
      totalScriptableComponents: allComponents.length,
      exportedComponents: exportedComponents.length,
      exportedControls,
    },
    ...(format === "control_map" || format === "both" ? { components: exportedComponents } : {}),
    ...(format === "manifest" || format === "both" ? { manifest } : {}),
    warnings,
  };
}

function findCloseMatch(needle: string, candidates: string[]): string | undefined {
  const lower = needle.toLowerCase();
  const exactCi = candidates.find((c) => c.toLowerCase() === lower);
  if (exactCi) return exactCi;

  const subMatch = candidates.find(
    (c) => c.toLowerCase().includes(lower) || lower.includes(c.toLowerCase())
  );
  if (subMatch) return subMatch;

  const needleTokens = new Set(lower.split(/[._\-\s]+/).filter(Boolean));
  let bestCandidate: string | undefined;
  let bestScore = 0;

  for (const candidate of candidates) {
    const tokens = candidate
      .toLowerCase()
      .split(/[._\-\s]+/)
      .filter(Boolean);
    let overlap = 0;
    for (const t of tokens) {
      if (needleTokens.has(t)) overlap++;
    }
    if (overlap > bestScore) {
      bestScore = overlap;
      bestCandidate = candidate;
    }
  }

  return bestScore > 0 ? bestCandidate : undefined;
}

/**
 * Validates a logical-ID controls manifest against a connected Q-SYS Core or emulator.
 */
export async function validateControlsManifest(
  client: QrcClient,
  coreId: string,
  manifest: Record<string, ManifestInputEntry>,
  options?: { strictUnbound?: boolean }
): Promise<ManifestValidationReport> {
  let engineStatus: QrcEngineStatus | null = client.lastEngineStatus;
  try {
    engineStatus = await client.getStatus();
  } catch {
    // Best-effort status fetch
  }

  const isEmulator = Boolean(engineStatus?.IsEmulator);
  const warnings: string[] = [];
  if (isEmulator) {
    warnings.push(
      "Validating against an emulated Core (IsEmulator=true). Control names match the design, but test runtime QRWC on hardware or V-Core."
    );
  }

  const components = await client.getComponents();
  const componentMap = new Map(components.map((c) => [c.Name, c]));
  const componentNames = components.map((c) => c.Name);

  const controlsCache = new Map<string, Map<string, QrcControlLike>>();
  const uniqueTargetComponents = new Set<string>();
  for (const entry of Object.values(manifest)) {
    if (entry.coreComponent && componentMap.has(entry.coreComponent)) {
      uniqueTargetComponents.add(entry.coreComponent);
    }
  }

  await Promise.all(
    [...uniqueTargetComponents].map(async (compName) => {
      try {
        const res = await client.getComponentControls(compName);
        const map = new Map<string, QrcControlLike>();
        for (const ctrl of res.Controls ?? []) {
          map.set(ctrl.Name, ctrl as QrcControlLike);
        }
        controlsCache.set(compName, map);
      } catch (err) {
        warnings.push(
          `Failed to inspect component "${compName}": ${err instanceof Error ? err.message : String(err)}`
        );
      }
    })
  );

  const strictUnbound = Boolean(options?.strictUnbound);
  const entryResults: ManifestEntryValidation[] = [];
  let validEntries = 0;
  let unboundEntries = 0;
  let errorCount = 0;
  let warningCount = 0;

  for (const [logicalId, entry] of Object.entries(manifest)) {
    const issues: ManifestEntryValidation["issues"] = [];
    const compName = entry.coreComponent?.trim() || null;
    const ctrlName = entry.coreControl?.trim() || null;

    if (!compName || !ctrlName) {
      unboundEntries++;
      const severity = strictUnbound ? "error" : "warning";
      if (severity === "error") errorCount++;
      else warningCount++;
      issues.push({
        code: "unbound",
        severity,
        message: `Manifest entry "${logicalId}" is unbound (coreComponent or coreControl is null/empty).`,
        suggestion: "Run qsys_export_control_map to discover exact Code Names and control names.",
      });
      entryResults.push({
        logicalId,
        status: strictUnbound ? "error" : "unbound",
        coreComponent: entry.coreComponent,
        coreControl: entry.coreControl,
        issues,
      });
      continue;
    }

    const compInfo = componentMap.get(compName);
    if (!compInfo) {
      errorCount++;
      const closeComp = findCloseMatch(compName, componentNames);
      issues.push({
        code: "component_not_found",
        severity: "error",
        message: `Component "${compName}" was not found via Component.GetComponents.`,
        suggestion: closeComp
          ? `Did you mean "${closeComp}"? Verify exact Code Name and Script Access = External/All.`
          : "Verify the component has a Code Name and Script Access set to 'External' or 'All' in Q-SYS Designer.",
      });
      entryResults.push({
        logicalId,
        status: "error",
        coreComponent: compName,
        coreControl: ctrlName,
        issues,
      });
      continue;
    }

    const compControls = controlsCache.get(compName);
    const controlNames = compControls ? [...compControls.keys()] : [];
    const rawControl = compControls?.get(ctrlName);
    if (!rawControl) {
      errorCount++;
      const closeCtrl = findCloseMatch(ctrlName, controlNames);
      issues.push({
        code: "control_not_found",
        severity: "error",
        message: `Control "${ctrlName}" does not exist on component "${compName}".`,
        suggestion: closeCtrl
          ? `Did you mean "${closeCtrl}"? (Q-SYS control names are case-sensitive)`
          : `Available controls on "${compName}": ${controlNames.slice(0, 10).join(", ")}${controlNames.length > 10 ? ", ..." : ""}`,
      });
      entryResults.push({
        logicalId,
        status: "error",
        coreComponent: compName,
        coreControl: ctrlName,
        issues,
      });
      continue;
    }

    const classified = classifyControl(rawControl, compInfo.Type);
    const readOnly = isReadOnlyDirection(rawControl.Direction);
    const writeOnly = isWriteOnlyDirection(rawControl.Direction);
    const typeLower = (rawControl.Type ?? "").toLowerCase();

    if (
      (entry.kind === "write" || entry.kind === "trigger" || entry.kind === "momentary") &&
      readOnly
    ) {
      errorCount++;
      issues.push({
        code: "direction_mismatch",
        severity: "error",
        message: `Manifest entry "${logicalId}" declares kind="${entry.kind}", but "${compName}.${ctrlName}" is Direction="${rawControl.Direction}".`,
        suggestion: `Change manifest kind to "read" or point to a writable control.`,
      });
    } else if (entry.kind === "read" && (writeOnly || typeLower === "trigger")) {
      errorCount++;
      issues.push({
        code: "direction_mismatch",
        severity: "error",
        message: `Manifest entry "${logicalId}" declares kind="read", but "${compName}.${ctrlName}" is a write-only/Trigger control.`,
        suggestion: `Change manifest kind to "trigger" or "write".`,
      });
    }

    if (entry.kind === "trigger" && typeLower && typeLower !== "trigger" && typeLower !== "boolean") {
      warningCount++;
      issues.push({
        code: "type_mismatch",
        severity: "warning",
        message: `Manifest entry "${logicalId}" declares kind="trigger", but "${compName}.${ctrlName}" has Type="${rawControl.Type}".`,
      });
    }

    if (
      entry.kind === "momentary" &&
      typeLower &&
      typeLower !== "boolean" &&
      typeLower !== "trigger"
    ) {
      warningCount++;
      issues.push({
        code: "type_mismatch",
        severity: "warning",
        message: `Manifest entry "${logicalId}" declares kind="momentary", but "${compName}.${ctrlName}" has Type="${rawControl.Type}".`,
      });
    }

    if (
      entry.archetype?.toLowerCase() === "combo" &&
      (!rawControl.Choices || rawControl.Choices.length === 0)
    ) {
      warningCount++;
      issues.push({
        code: "type_mismatch",
        severity: "warning",
        message: `Manifest entry "${logicalId}" declares archetype="combo", but "${compName}.${ctrlName}" has no Choices array.`,
      });
    }

    if (
      entry.bindMode === "value" &&
      classified.archetype === "fader" &&
      classified.hasPosition
    ) {
      warningCount++;
      issues.push({
        code: "taper_bind_recommendation",
        severity: "warning",
        message: `Manifest entry "${logicalId}" requests bindMode="value" on tapered fader "${compName}.${ctrlName}".`,
        suggestion: `Use bindMode="position" (0..1) so the Core applies its native dB taper, and display Legend/String.`,
      });
    }

    const hasError = issues.some((i) => i.severity === "error");
    const hasWarn = issues.some((i) => i.severity === "warning");
    if (!hasError && !hasWarn) {
      validEntries++;
    } else if (!hasError) {
      validEntries++;
    }

    entryResults.push({
      logicalId,
      status: hasError ? "error" : hasWarn ? "warning" : "valid",
      coreComponent: compName,
      coreControl: ctrlName,
      issues,
      discovered: classified,
    });
  }

  return {
    coreId,
    timestamp: new Date().toISOString(),
    valid: errorCount === 0,
    isEmulator,
    summary: {
      totalEntries: entryResults.length,
      validEntries,
      unboundEntries,
      errors: errorCount,
      warnings: warningCount,
    },
    entries: entryResults,
    warnings,
  };
}

/**
 * Performs a zero-dependency RFC 6455 HTTP/HTTPS WebSocket upgrade handshake probe
 * against the Core's QRWC endpoint (`/qrc-public-api/v0`).
 */
export async function probeQrwcWebSocket(
  options: QrwcWsProbeOptions
): Promise<QrwcWsProbeResult> {
  const scheme = options.scheme ?? "wss";
  const port = options.port ?? (scheme === "wss" ? 443 : 80);
  const path = options.path
    ? options.path.startsWith("/")
      ? options.path
      : `/${options.path}`
    : "/qrc-public-api/v0";
  const timeoutMs = options.timeoutMs ?? 3000;
  const url = `${scheme}://${options.host}:${port}${path}`;
  const start = Date.now();

  return new Promise<QrwcWsProbeResult>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | null = null;
    let req: http.ClientRequest | null = null;

    const finish = (result: Omit<QrwcWsProbeResult, "latencyMs">) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve({
        ...result,
        latencyMs: Date.now() - start,
      });
    };

    const key = crypto.randomBytes(16).toString("base64");
    const headers: http.OutgoingHttpHeaders = {
      Connection: "Upgrade",
      Upgrade: "websocket",
      "Sec-WebSocket-Key": key,
      "Sec-WebSocket-Version": "13",
    };

    if (scheme === "wss") {
      req = https.request({
        host: options.host,
        port,
        path,
        method: "GET",
        headers,
        agent: false,
        rejectUnauthorized: !(options.allowSelfSignedTls ?? false),
      });
    } else {
      req = http.request({
        host: options.host,
        port,
        path,
        method: "GET",
        headers,
        agent: false,
      });
    }

    timer = setTimeout(() => {
      req?.destroy();
      finish({
        reachable: false,
        upgraded: false,
        url,
        scheme,
        port,
        path,
        tlsError: false,
        timedOut: true,
        error: `WebSocket probe timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);

    req.on("upgrade", (res, socket) => {
      socket.on("error", () => {});
      socket.destroy();
      finish({
        reachable: true,
        upgraded: true,
        url,
        scheme,
        port,
        path,
        statusCode: res.statusCode ?? 101,
        tlsError: false,
        timedOut: false,
      });
    });

    req.on("response", (res) => {
      res.resume();
      finish({
        reachable: true,
        upgraded: false,
        url,
        scheme,
        port,
        path,
        statusCode: res.statusCode,
        tlsError: false,
        timedOut: false,
        error: `HTTP ${res.statusCode ?? 0} ${res.statusMessage ?? ""}`.trim(),
      });
    });

    req.on("error", (err: NodeJS.ErrnoException) => {
      const tlsError = Boolean(err.code && TLS_ERROR_CODES.has(err.code));
      finish({
        reachable: false,
        upgraded: false,
        url,
        scheme,
        port,
        path,
        tlsError,
        timedOut: false,
        error: err.message,
      });
    });

    req.end();
  });
}

/**
 * Runs the QRWC preflight readiness checklist against a Q-SYS Core:
 * 1. Engine Status (Run mode, Emulator vs Hardware/V-Core, Redundancy)
 * 2. Script Access visibility & required Named Components
 * 3. Optional QRWC WebSocket upgrade probe on `/qrc-public-api/v0`
 */
export async function runQrwcPreflight(
  client: QrcClient,
  coreId: string,
  host: string,
  options?: QrwcPreflightOptions
): Promise<QrwcPreflightReport> {
  const checks: QrwcPreflightCheck[] = [];
  const notes: string[] = [];

  let engineStatus: QrcEngineStatus | null = null;
  try {
    engineStatus = await client.getStatus();
    const isActive = engineStatus.State === "Active";
    checks.push({
      name: "engine_status",
      status: isActive ? "pass" : "fail",
      detail: `Platform=${engineStatus.Platform}, Design="${engineStatus.DesignName}", State=${engineStatus.State}, IsEmulator=${engineStatus.IsEmulator}, IsRedundant=${engineStatus.IsRedundant}`,
      ...(isActive
        ? {}
        : {
            remediation:
              "Load the design onto the Core and ensure Engine State is Active (Run mode).",
          }),
    });

    if (engineStatus.IsEmulator) {
      notes.push(
        "Emulation detected (IsEmulator=true): QRC/MCP tools work for discovery and validation, but the runtime QRWC WebSocket endpoint requires hardware Core or V-Core."
      );
    }
    if (engineStatus.IsRedundant) {
      notes.push(
        `Redundant Core detected (DesignCode="${engineStatus.DesignCode}"). Configure primary + backup failover and confirm DesignCode matches across peers.`
      );
    }
  } catch (err) {
    checks.push({
      name: "engine_status",
      status: "fail",
      detail: `StatusGet failed: ${err instanceof Error ? err.message : String(err)}`,
      remediation: "Verify Core QRC connectivity and logon credentials.",
    });
  }

  let scriptableComponentCount = 0;
  const missingComponents: Array<{ name: string; suggestion?: string }> = [];

  try {
    const components = await client.getComponents();
    scriptableComponentCount = components.length;
    const componentNames = components.map((c) => c.Name);
    const componentSet = new Set(componentNames);

    for (const reqName of options?.requiredComponents ?? []) {
      if (!componentSet.has(reqName)) {
        missingComponents.push({
          name: reqName,
          suggestion: findCloseMatch(reqName, componentNames),
        });
      }
    }

    if (scriptableComponentCount === 0) {
      checks.push({
        name: "script_access",
        status: "fail",
        detail: "Component.GetComponents returned 0 scriptable components.",
        remediation:
          "In Q-SYS Designer, assign Code Names to target components and set Script Access to 'External' or 'All'.",
      });
    } else if (missingComponents.length > 0) {
      const desc = missingComponents
        .map((m) => (m.suggestion ? `${m.name} (did you mean ${m.suggestion}?)` : m.name))
        .join(", ");
      checks.push({
        name: "script_access",
        status: "fail",
        detail: `Missing required scriptable components: ${desc}. (${scriptableComponentCount} total scriptable components visible.)`,
        remediation:
          "Verify exact case-sensitive Code Names and ensure Script Access is set to 'External' or 'All' in Q-SYS Designer.",
      });
    } else {
      checks.push({
        name: "script_access",
        status: "pass",
        detail: `${scriptableComponentCount} scriptable Named Components visible${
          options?.requiredComponents?.length
            ? `; all ${options.requiredComponents.length} required components found`
            : ""
        }.`,
      });
    }
  } catch (err) {
    checks.push({
      name: "script_access",
      status: "fail",
      detail: `Component.GetComponents failed: ${err instanceof Error ? err.message : String(err)}`,
      remediation: "Verify Core QRC readiness before running QRWC preflight.",
    });
  }

  let wsProbe: QrwcWsProbeResult | null = null;
  if (options?.probeWebSocket === false) {
    checks.push({
      name: "qrwc_websocket",
      status: "skipped",
      detail: "WebSocket upgrade probe skipped (probeWebSocket=false).",
    });
  } else {
    wsProbe = await probeQrwcWebSocket({
      host,
      scheme: options?.wsScheme,
      port: options?.wsPort,
      path: options?.wsPath,
      allowSelfSignedTls: options?.allowSelfSignedTls,
      timeoutMs: options?.timeoutMs,
    });

    if (wsProbe.upgraded) {
      checks.push({
        name: "qrwc_websocket",
        status: "pass",
        detail: `WebSocket upgrade succeeded (HTTP ${wsProbe.statusCode}) at ${wsProbe.url} in ${wsProbe.latencyMs}ms.`,
      });
    } else if (engineStatus?.IsEmulator) {
      checks.push({
        name: "qrwc_websocket",
        status: "warn",
        detail: `QRWC endpoint ${wsProbe.url} did not upgrade on Emulation (${wsProbe.error ?? "unavailable"}).`,
        remediation:
          "Expected on Emulation — validate control wiring via MCP tools now, and run runtime QRWC tests against hardware Core or V-Core.",
      });
    } else if (wsProbe.tlsError) {
      checks.push({
        name: "qrwc_websocket",
        status: "fail",
        detail: `TLS verification failed probing ${wsProbe.url}: ${wsProbe.error}`,
        remediation:
          "Install/trust the Core's TLS certificate on client devices before loading HTTPS/wss panels (or test with allowSelfSignedTls=true / ws://).",
      });
    } else if (wsProbe.statusCode === 404) {
      checks.push({
        name: "qrwc_websocket",
        status: "fail",
        detail: `HTTP 404 at ${wsProbe.url} — QRWC endpoint is not enabled.`,
        remediation:
          "Enable 'Q-SYS Remote WebSocket Control' in Core Manager -> Network -> Services -> Management.",
      });
    } else {
      checks.push({
        name: "qrwc_websocket",
        status: "fail",
        detail: `WebSocket probe failed for ${wsProbe.url}: ${wsProbe.error ?? "unknown error"}`,
        remediation:
          "Confirm Q-SYS Remote WebSocket Control is enabled in Core Manager, verify Core IP/port/firewall, and match ws:// vs wss://.",
      });
    }
  }

  const hasFail = checks.some((c) => c.status === "fail");
  let verdict: QrwcPreflightReport["verdict"];
  if (hasFail) {
    verdict = "NOT_READY";
  } else if (engineStatus?.IsEmulator) {
    verdict = "READY_FOR_DEV_ONLY";
  } else {
    verdict = "READY";
  }

  return {
    coreId,
    host,
    timestamp: new Date().toISOString(),
    verdict,
    engineStatus,
    scriptableComponentCount,
    missingComponents,
    wsProbe,
    checks,
    notes,
  };
}
