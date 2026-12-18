import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export interface AuditedComponent {
  name: string;
  type: string;
  codeName?: string;
  scriptAccess: string;
  qrcAccessible: boolean;
  issue?: string;
}

export interface DesignAuditReport {
  filePath: string;
  designName?: string;
  totalComponents: number;
  qrcAccessibleCount: number;
  inaccessibleCount: number;
  components: AuditedComponent[];
  recommendations: string[];
}

const MAX_DESIGN_FILE_BYTES = 25 * 1024 * 1024;
const ALLOWED_DESIGN_EXTENSIONS = new Set([".qsys", ".xml", ".qsysx"]);

function getAttr(tag: string, attr: string): string | undefined {
  const m = tag.match(new RegExp(`\\b${attr}="([^"]*)"`, "i"));
  return m?.[1];
}

/**
 * Audits a Q-SYS XML / .qsys design file offline to identify components that are
 * missing a Code Name or have Script Access set to None/Script (making them invisible to QRC).
 */
export function auditQsysDesignXml(xml: string, sourceLabel = "<inline>"): DesignAuditReport {
  const designNameMatch = xml.match(/<Design\b[^>]*\bName="([^"]+)"/i);
  const designName = designNameMatch?.[1];

  const components: AuditedComponent[] = [];
  const compRegex = /<Component\b([^>]*)>/gi;
  let match: RegExpExecArray | null;

  while ((match = compRegex.exec(xml)) !== null) {
    const attrs = match[1] ?? "";
    const name = getAttr(attrs, "Name") ?? getAttr(attrs, "PrettyName") ?? "(unnamed)";
    const type = getAttr(attrs, "Type") ?? "unknown";
    const codeName = getAttr(attrs, "CodeName") || getAttr(attrs, "CustomName") || undefined;
    const scriptAccess = getAttr(attrs, "ScriptAccess") ?? "None";

    const accessOk = /^(external|all)$/i.test(scriptAccess);
    const hasCodeName = Boolean(codeName && codeName.trim().length > 0);
    const qrcAccessible = accessOk && hasCodeName;

    let issue: string | undefined;
    if (!hasCodeName && !accessOk) {
      issue = `Missing CodeName and ScriptAccess="${scriptAccess}" (set CodeName and ScriptAccess=External or All)`;
    } else if (!hasCodeName) {
      issue = "Missing CodeName (QRC Component.GetComponents requires a CodeName)";
    } else if (!accessOk) {
      issue = `ScriptAccess="${scriptAccess}" hides this component from QRC (change to External or All)`;
    }

    components.push({
      name,
      type,
      codeName,
      scriptAccess,
      qrcAccessible,
      ...(issue ? { issue } : {}),
    });
  }

  const qrcAccessibleCount = components.filter((c) => c.qrcAccessible).length;
  const inaccessibleCount = components.length - qrcAccessibleCount;

  const recommendations: string[] = [];
  if (inaccessibleCount > 0) {
    recommendations.push(
      `${inaccessibleCount} component(s) will NOT appear in QRC discovery. In Q-SYS Designer, select each component you want AI agents to monitor/control, assign a Code Name, and set Script Access = External (or All).`
    );
  }
  if (components.length === 0) {
    recommendations.push(
      "No <Component ...> tags found. Note: binary/compressed .qsys archives should be exported or extracted to XML before offline auditing."
    );
  }

  return {
    filePath: sourceLabel,
    designName,
    totalComponents: components.length,
    qrcAccessibleCount,
    inaccessibleCount,
    components,
    recommendations,
  };
}

export function auditQsysDesignFile(filePath: string): DesignAuditReport {
  const baseDir = path.resolve(
    process.env.QSYS_DESIGNS_DIR ?? path.join(process.cwd(), "designs")
  );
  const resolved = path.resolve(baseDir, filePath);
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new Error(
      `Access denied: design filePath "${filePath}" must reside inside designs directory "${baseDir}".`
    );
  }

  const ext = path.extname(resolved).toLowerCase();
  if (!ALLOWED_DESIGN_EXTENSIONS.has(ext)) {
    throw new Error(
      `Unsupported design file extension "${ext || "(none)"}". Allowed: ${[...ALLOWED_DESIGN_EXTENSIONS].join(", ")}.`
    );
  }

  if (!fs.existsSync(baseDir)) {
    throw new Error(`Designs directory does not exist: "${baseDir}".`);
  }
  const realBase = fs.realpathSync(baseDir);
  const realFile = fs.realpathSync(resolved);
  if (!realFile.startsWith(realBase + path.sep)) {
    throw new Error(
      `Access denied: symlink resolves outside designs directory "${realBase}".`
    );
  }

  const stat = fs.statSync(realFile);
  if (stat.size > MAX_DESIGN_FILE_BYTES) {
    throw new Error(
      `Design file "${realFile}" (${stat.size} bytes) exceeds max allowed size of ${MAX_DESIGN_FILE_BYTES} bytes.`
    );
  }

  let buf: Buffer = fs.readFileSync(realFile);
  // Support raw gzip-compressed XML exports if applicable
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    buf = zlib.gunzipSync(buf, { maxOutputLength: MAX_DESIGN_FILE_BYTES });
  }

  const isZipArchive =
    buf.length >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    ((buf[2] === 0x03 && buf[3] === 0x04) || (buf[2] === 0x05 && buf[3] === 0x06));
  const isSqlite = buf.subarray(0, 16).toString("ascii") === "SQLite format 3\0";

  if (isZipArchive || isSqlite || buf.includes(0x00)) {
    throw new Error(
      `Design file "${realFile}" appears to be a binary/compressed/encrypted Q-SYS Designer archive rather than plain UTF-8 XML. Export or extract the design XML before offline auditing.`
    );
  }

  const text = buf.toString("utf8");
  if (!/<[A-Za-z?]/.test(text)) {
    throw new Error(
      `Design file "${realFile}" does not contain readable Q-SYS XML markup.`
    );
  }

  return auditQsysDesignXml(text, realFile);
}
