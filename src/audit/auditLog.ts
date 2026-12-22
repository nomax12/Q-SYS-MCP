import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname } from "node:path";
import type { WriteAuditEntry } from "../qrc/types.js";

/**
 * Append-only JSONL persistent audit log (ROADMAP 5.1 / gateway G0.4).
 *
 * - Writes one JSON line per entry synchronously so ordering is preserved and
 *   entries survive crashes or redeploys.
 * - Creates directories with mode 0700 and files with mode 0600 (owner-only).
 * - Rotates by size (`audit.jsonl` -> `audit.jsonl.1` ... `audit.jsonl.<keep>`).
 * - Redacts fields whose names look like secrets at any depth before writing.
 */

export interface AuditLogOptions {
  path: string;
  /** Rotate when appending a record would exceed this size in bytes. Default 10 MiB. */
  maxBytes?: number;
  /** Number of rotated files to retain. Default 5. */
  keep?: number;
}

const SECRET_KEY = /(authorization|password|passwd|secret|token|api[-_]?key|cookie)/i;
export const REDACTED = "[redacted]";

export class PersistentAuditLog {
  readonly path: string;
  private readonly maxBytes: number;
  private readonly keep: number;

  constructor(options: AuditLogOptions) {
    this.path = options.path;
    this.maxBytes = options.maxBytes ?? 10 * 1024 * 1024;
    this.keep = Math.max(1, options.keep ?? 5);
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const fd = openSync(this.path, "a", 0o600);
    closeSync(fd);
    this.ensureTrailingNewline();
  }

  private ensureTrailingNewline(): void {
    const size = this.currentSize();
    if (size === 0) return;
    const fd = openSync(this.path, "r");
    try {
      const buf = Buffer.alloc(1);
      const bytesRead = readSync(fd, buf, 0, 1, size - 1);
      if (bytesRead === 1 && buf[0] !== 0x0a) {
        appendFileSync(this.path, "\n", { encoding: "utf8", mode: 0o600 });
      }
    } finally {
      closeSync(fd);
    }
  }

  append(entry: WriteAuditEntry): void {
    const line = JSON.stringify(redact(entry)) + "\n";
    const size = this.currentSize();
    if (size > 0 && size + Buffer.byteLength(line, "utf8") > this.maxBytes) {
      this.rotate();
    }
    appendFileSync(this.path, line, { encoding: "utf8", mode: 0o600 });
  }

  /**
   * Read up to `limit` newest entries in chronological (oldest-first) order
   * across the active file and rotated archives. Malformed lines (for example
   * a partial write from an unclean shutdown) are skipped rather than crashing startup.
   */
  readRecent(limit: number): WriteAuditEntry[] {
    if (limit <= 0) return [];
    const records: WriteAuditEntry[] = [];
    for (let i = 0; i <= this.keep && records.length < limit; i++) {
      const file = i === 0 ? this.path : `${this.path}.${i}`;
      if (!existsSync(file)) break;
      const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
      const parsed: WriteAuditEntry[] = [];
      for (const line of lines) {
        try {
          const item = JSON.parse(line) as WriteAuditEntry;
          if (item && typeof item === "object" && typeof item.id === "string") {
            parsed.push(item);
          }
        } catch {
          // Skip truncated or corrupted lines so startup and rollback remain resilient
        }
      }
      records.unshift(...parsed.slice(-(limit - records.length)));
    }
    return records;
  }

  private currentSize(): number {
    try {
      return statSync(this.path).size;
    } catch {
      return 0;
    }
  }

  private rotate(): void {
    rmSync(`${this.path}.${this.keep}`, { force: true });
    for (let i = this.keep - 1; i >= 1; i--) {
      const from = `${this.path}.${i}`;
      if (existsSync(from)) {
        renameSync(from, `${this.path}.${i + 1}`);
      }
    }
    renameSync(this.path, `${this.path}.1`);
  }
}

/** Recursively redact values whose property name looks like a credential or secret. */
export function redact<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => redact(item)) as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      out[key] = SECRET_KEY.test(key) ? REDACTED : redact(v);
    }
    return out as T;
  }
  return value;
}
