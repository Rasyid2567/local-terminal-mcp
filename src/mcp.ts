import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "./config";
import type { AuditLogger } from "./audit";
import { redactPreview } from "./audit";
import type { TerminalManager } from "./terminal";
import { editFileTool, listDirTool, readFileTool, writeFileTool } from "./files";

export interface RequestMeta {
  authMethod: string;
  ip: string;
}

function jsonText(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errorText(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text" as const, text: `Error: ${message}` }],
  };
}

export function createMcpServer(
  config: Config,
  terminal: TerminalManager,
  audit: AuditLogger,
  meta: RequestMeta
): McpServer {
  const server = new McpServer({
    name: "local-terminal-mcp",
    version: "1.0.0",
  });

  async function runAudited<T>(
    tool: string,
    details: Record<string, unknown>,
    fn: () => Promise<T>
  ) {
    const start = performance.now();
    try {
      const result = await fn();
      await audit.log({
        event: "tool_call",
        tool,
        ok: true,
        durationMs: Math.round(performance.now() - start),
        authMethod: meta.authMethod,
        ip: meta.ip,
        details,
      });
      return jsonText(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await audit.log({
        event: "tool_call",
        tool,
        ok: false,
        durationMs: Math.round(performance.now() - start),
        authMethod: meta.authMethod,
        ip: meta.ip,
        details,
        error: message,
      });
      return errorText(err);
    }
  }

  // --- Terminal: One-shot & background commands ---

  server.registerTool(
    "run_command",
    {
      title: "Run Terminal Command",
      description:
        "Execute a shell command on the host machine. Set background=true to run long-lived commands (servers, builds, watchers) and inspect them later with process_output / process_kill.",
      inputSchema: {
        command: z.string().min(1).describe("Shell command to execute."),
        cwd: z.string().optional().describe("Working directory (defaults to server cwd)."),
        env: z
          .record(z.string(), z.string())
          .optional()
          .describe("Extra environment variables to merge with process.env."),
        timeout_ms: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(`Timeout in milliseconds (default ${config.defaultTimeoutMs}, max ${config.maxTimeoutMs}).`),
        shell: z.string().optional().describe(`Shell binary (default ${config.defaultShell}).`),
        background: z
          .boolean()
          .optional()
          .describe("Run command in the background and return immediately with a process ID."),
      },
    },
    async (args) =>
      runAudited(
        "run_command",
        {
          command: redactPreview(args.command),
          cwd: args.cwd,
          background: Boolean(args.background),
        },
        () =>
          terminal.runCommand({
            command: args.command,
            cwd: args.cwd,
            env: args.env,
            timeoutMs: args.timeout_ms,
            shell: args.shell,
            background: args.background,
          })
      )
  );

  // --- Terminal: Persistent shell sessions ---

  server.registerTool(
    "session_create",
    {
      title: "Create Shell Session",
      description:
        "Start a persistent shell session that preserves working directory, exported env vars, and shell state across calls.",
      inputSchema: {
        name: z.string().optional().describe("Optional human-readable label for the session."),
        cwd: z.string().optional().describe("Initial working directory (defaults to home dir)."),
        shell: z.string().optional().describe(`Shell binary (default ${config.defaultShell}).`),
        env: z.record(z.string(), z.string()).optional().describe("Extra environment variables."),
      },
    },
    async (args) =>
      runAudited(
        "session_create",
        { name: args.name, cwd: args.cwd, shell: args.shell },
        async () => terminal.sessionCreate(args)
      )
  );

  server.registerTool(
    "session_exec",
    {
      title: "Execute in Shell Session",
      description:
        "Run a command inside an existing persistent shell session. Returns stdout, stderr, exit code, and updated cwd.",
      inputSchema: {
        session_id: z.string().min(1).describe("Session ID returned by session_create."),
        command: z.string().min(1).describe("Command to run in the persistent session."),
        timeout_ms: z.number().int().positive().optional().describe("Timeout in milliseconds."),
      },
    },
    async (args) =>
      runAudited(
        "session_exec",
        { session_id: args.session_id, command: redactPreview(args.command) },
        () => terminal.sessionExec(args.session_id, args.command, args.timeout_ms)
      )
  );

  server.registerTool(
    "session_list",
    {
      title: "List Shell Sessions",
      description: "List all persistent shell sessions and their status.",
      inputSchema: {},
    },
    async () => runAudited("session_list", {}, async () => terminal.sessionList())
  );

  server.registerTool(
    "session_close",
    {
      title: "Close Shell Session",
      description: "Terminate and remove a persistent shell session.",
      inputSchema: {
        session_id: z.string().min(1).describe("Session ID to close."),
      },
    },
    async (args) =>
      runAudited("session_close", { session_id: args.session_id }, async () =>
        terminal.sessionClose(args.session_id)
      )
  );

  // --- Terminal: Background process management ---

  server.registerTool(
    "process_list",
    {
      title: "List Background Processes",
      description: "List all background processes started via run_command(background=true).",
      inputSchema: {},
    },
    async () => runAudited("process_list", {}, async () => terminal.listProcesses())
  );

  server.registerTool(
    "process_output",
    {
      title: "Get Background Process Output",
      description: "Fetch buffered stdout, stderr, and status of a background process.",
      inputSchema: {
        process_id: z.string().min(1).describe("Process ID returned by run_command."),
      },
    },
    async (args) =>
      runAudited("process_output", { process_id: args.process_id }, async () =>
        terminal.getProcessOutput(args.process_id)
      )
  );

  server.registerTool(
    "process_kill",
    {
      title: "Kill Background Process",
      description: "Send a signal (SIGTERM, SIGKILL, or SIGINT) to a background process.",
      inputSchema: {
        process_id: z.string().min(1).describe("Process ID to signal."),
        signal: z.enum(["SIGTERM", "SIGKILL", "SIGINT"]).optional().describe("Signal to send."),
      },
    },
    async (args) =>
      runAudited(
        "process_kill",
        { process_id: args.process_id, signal: args.signal ?? "SIGTERM" },
        async () => terminal.killProcess(args.process_id, args.signal)
      )
  );

  // --- Files ---

  server.registerTool(
    "read_file",
    {
      title: "Read File",
      description: "Read a UTF-8 text file, optionally specifying 1-based start_line and end_line.",
      inputSchema: {
        path: z.string().min(1).describe("Absolute or relative file path."),
        start_line: z.number().int().positive().optional().describe("1-based start line."),
        end_line: z.number().int().positive().optional().describe("1-based end line (inclusive)."),
      },
    },
    async (args) =>
      runAudited(
        "read_file",
        { path: args.path, start_line: args.start_line, end_line: args.end_line },
        () =>
          readFileTool({
            filePath: args.path,
            startLine: args.start_line,
            endLine: args.end_line,
            maxBytes: config.maxOutputBytes,
          })
      )
  );

  server.registerTool(
    "write_file",
    {
      title: "Write File",
      description:
        "Create, overwrite, or append to a UTF-8 text file. Automatically creates parent directories.",
      inputSchema: {
        path: z.string().min(1).describe("Absolute or relative file path."),
        content: z.string().describe("Text content to write."),
        append: z.boolean().optional().describe("Append instead of overwriting."),
      },
    },
    async (args) =>
      runAudited(
        "write_file",
        { path: args.path, bytes: Buffer.byteLength(args.content, "utf8"), append: Boolean(args.append) },
        () =>
          writeFileTool({
            filePath: args.path,
            content: args.content,
            append: args.append,
          })
      )
  );

  server.registerTool(
    "edit_file",
    {
      title: "Edit File",
      description: "Replace exact target text inside a UTF-8 file.",
      inputSchema: {
        path: z.string().min(1).describe("Absolute or relative file path."),
        target: z.string().min(1).describe("Exact text to find."),
        replacement: z.string().describe("Replacement text."),
        replace_all: z.boolean().optional().describe("Replace all occurrences instead of first."),
      },
    },
    async (args) =>
      runAudited(
        "edit_file",
        { path: args.path, replace_all: Boolean(args.replace_all) },
        () =>
          editFileTool({
            filePath: args.path,
            target: args.target,
            replacement: args.replacement,
            replaceAll: args.replace_all,
          })
      )
  );

  server.registerTool(
    "list_dir",
    {
      title: "List Directory",
      description: "List files and directories inside a given path with type, size, and mtime.",
      inputSchema: {
        path: z.string().min(1).optional().describe("Directory path (defaults to server cwd)."),
      },
    },
    async (args) =>
      runAudited("list_dir", { path: args.path ?? "." }, () => listDirTool(args.path ?? "."))
  );

  return server;
}
