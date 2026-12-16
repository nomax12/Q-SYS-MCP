import fs from "node:fs";
import path from "node:path";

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
  const resolved = path.resolve(filePath);
  const raw = fs.readFileSync(resolved, "utf8");
  return auditQsysDesignXml(raw, resolved);
}
