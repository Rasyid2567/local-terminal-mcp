import { timingSafeEqual } from "node:crypto";
import type { Config } from "./config";

export type AuthMethod = "bearer" | "secret_path" | "none";

export interface AuthResult {
  ok: boolean;
  method: AuthMethod;
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    // Compare dummy buffers of equal length to reduce timing leak on length mismatch
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

export function extractBearerToken(authHeader: string | null): string | null {
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

export function authenticateRequest(
  request: Request,
  config: Config,
  secretParam?: string
): AuthResult {
  const bearer = extractBearerToken(request.headers.get("authorization"));
  if (bearer && safeEqual(bearer, config.authToken)) {
    return { ok: true, method: "bearer" };
  }

  if (config.allowSecretPath && secretParam && safeEqual(secretParam, config.authToken)) {
    return { ok: true, method: "secret_path" };
  }

  return { ok: false, method: "none" };
}
