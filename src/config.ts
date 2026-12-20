import path from "node:path";

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
  if (normalized === "false" || normalized === "0" || normalized === "no") return false;
  return fallback;
}

export interface Config {
  host: string;
  port: number;
  authToken: string;
  allowSecretPath: boolean;
  defaultShell: string;
  defaultTimeoutMs: number;
  maxTimeoutMs: number;
  maxOutputBytes: number;
  auditLogPath: string;
  enableJsonResponse: boolean;
}

export function loadConfig(): Config {
  const authToken = process.env.MCP_AUTH_TOKEN?.trim() ?? "";

  if (!authToken) {
    throw new Error(
      "MCP_AUTH_TOKEN is required. Run `bun run token:gen` or set MCP_AUTH_TOKEN in your .env file."
    );
  }

  if (authToken.length < 16) {
    throw new Error("MCP_AUTH_TOKEN must be at least 16 characters long.");
  }

  return {
    host: process.env.HOST?.trim() || "127.0.0.1",
    port: parsePositiveInt(process.env.PORT, 3737),
    authToken,
    allowSecretPath: parseBoolean(process.env.ALLOW_SECRET_PATH, true),
    defaultShell: process.env.DEFAULT_SHELL?.trim() || "/bin/bash",
    defaultTimeoutMs: parsePositiveInt(process.env.DEFAULT_TIMEOUT_MS, 30_000),
    maxTimeoutMs: parsePositiveInt(process.env.MAX_TIMEOUT_MS, 300_000),
    maxOutputBytes: parsePositiveInt(process.env.MAX_OUTPUT_BYTES, 100_000),
    auditLogPath: path.resolve(process.env.AUDIT_LOG_PATH?.trim() || "logs/audit.jsonl"),
    enableJsonResponse: parseBoolean(process.env.ENABLE_JSON_RESPONSE, false),
  };
}
