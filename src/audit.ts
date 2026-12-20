import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";

export interface AuditEntry {
  ts: string;
  event: string;
  tool?: string;
  ok: boolean;
  durationMs?: number;
  authMethod?: string;
  ip?: string;
  details?: Record<string, unknown>;
  error?: string;
}

export class AuditLogger {
  private dirReady: Promise<void> | null = null;
  private readonly logPath: string;

  constructor(logPath: string) {
    this.logPath = logPath;
  }

  private ensureDir(): Promise<void> {
    if (!this.dirReady) {
      this.dirReady = mkdir(path.dirname(this.logPath), { recursive: true }).then(() => undefined);
    }
    return this.dirReady;
  }

  async log(entry: Omit<AuditEntry, "ts">): Promise<void> {
    const record: AuditEntry = {
      ts: new Date().toISOString(),
      ...entry,
    };

    try {
      await this.ensureDir();
      await appendFile(this.logPath, `${JSON.stringify(record)}\n`, "utf8");
    } catch (err) {
      console.error("[audit] Failed to write audit log:", err);
    }
  }
}

export function redactPreview(value: string, maxLen = 300): string {
  if (value.length <= maxLen) return value;
  return `${value.slice(0, maxLen)}… [truncated ${value.length - maxLen} chars]`;
}
