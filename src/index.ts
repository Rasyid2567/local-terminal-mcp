import { Elysia } from "elysia";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { loadConfig } from "./config";
import { authenticateRequest } from "./auth";
import { AuditLogger } from "./audit";
import { TerminalManager } from "./terminal";
import { createMcpServer } from "./mcp";

const config = loadConfig();
const audit = new AuditLogger(config.auditLogPath);
const terminal = new TerminalManager(config);

function getClientIp(request: Request): string {
  const cf = request.headers.get("cf-connecting-ip");
  if (cf) return cf;
  const xff = request.headers.get("x-forwarded-for");
  if (xff) return xff.split(",")[0]?.trim() || "unknown";
  return request.headers.get("x-real-ip") || "local";
}

async function handleMcpRequest(request: Request, secretParam?: string): Promise<Response> {
  const ip = getClientIp(request);
  const auth = authenticateRequest(request, config, secretParam);

  if (!auth.ok) {
    await audit.log({
      event: "auth_failed",
      ok: false,
      ip,
      details: {
        method: request.method,
        hasSecretParam: Boolean(secretParam),
        hasAuthHeader: Boolean(request.headers.get("authorization")),
      },
    });
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32001, message: "Unauthorized" },
        id: null,
      }),
      {
        status: 401,
        headers: {
          "content-type": "application/json",
          "www-authenticate": 'Bearer realm="local-terminal-mcp"',
        },
      }
    );
  }

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: config.enableJsonResponse,
  });

  const server = createMcpServer(config, terminal, audit, {
    authMethod: auth.method,
    ip,
  });

  try {
    await server.connect(transport);
    return await transport.handleRequest(request);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await audit.log({
      event: "transport_error",
      ok: false,
      ip,
      authMethod: auth.method,
      error: message,
    });
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      }),
      {
        status: 500,
        headers: { "content-type": "application/json" },
      }
    );
  }
}

const app = new Elysia()
  .get("/health", () => ({
    status: "ok",
    uptimeSec: Math.round(process.uptime()),
  }))
  .all("/", ({ request }) => handleMcpRequest(request))
  .all("/mcp", ({ request }) => handleMcpRequest(request))
  .all("/mcp/:secret", ({ request, params }) => handleMcpRequest(request, params.secret))
  .all("/:secret", ({ request, params }) => handleMcpRequest(request, params.secret))
  .listen({
    hostname: config.host,
    port: config.port,
  });

console.log(`local-terminal-mcp listening on http://${config.host}:${config.port}`);
console.log(`  Auth header: Authorization: Bearer <MCP_AUTH_TOKEN>`);
if (config.allowSecretPath) {
  console.log(`  Secret path: http://${config.host}:${config.port}/<MCP_AUTH_TOKEN>`);
}
console.log(`  Health check: http://${config.host}:${config.port}/health`);
console.log(`  Audit log:    ${config.auditLogPath}`);

function shutdown(signal: string) {
  console.log(`\nReceived ${signal}, shutting down...`);
  terminal.shutdown();
  app.stop();
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
