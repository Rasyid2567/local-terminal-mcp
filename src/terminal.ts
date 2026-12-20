import { randomBytes } from "node:crypto";
import os from "node:os";
import type { ReadableStreamDefaultReader as NodeWebReader } from "node:stream/web";
import type { Config } from "./config";

function shortId(prefix: string): string {
  return `${prefix}_${randomBytes(4).toString("hex")}`;
}

export function truncateText(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) {
    return { text, truncated: false };
  }
  const headBytes = Math.floor(maxBytes * 0.6);
  const tailBytes = maxBytes - headBytes;
  const head = buf.subarray(0, headBytes).toString("utf8");
  const tail = buf.subarray(buf.byteLength - tailBytes).toString("utf8");
  const omitted = buf.byteLength - maxBytes;
  return {
    text: `${head}\n\n... [truncated ${omitted} bytes] ...\n\n${tail}`,
    truncated: true,
  };
}

class OutputRingBuffer {
  private chunks: string[] = [];
  private totalBytes = 0;
  private droppedBytes = 0;

  constructor(private readonly maxBytes: number) {}

  append(text: string): void {
    if (!text) return;
    const bytes = Buffer.byteLength(text, "utf8");
    this.chunks.push(text);
    this.totalBytes += bytes;

    while (this.totalBytes > this.maxBytes && this.chunks.length > 1) {
      const removed = this.chunks.shift()!;
      const removedBytes = Buffer.byteLength(removed, "utf8");
      this.totalBytes -= removedBytes;
      this.droppedBytes += removedBytes;
    }

    if (this.totalBytes > this.maxBytes && this.chunks.length === 1) {
      const buf = Buffer.from(this.chunks[0]!, "utf8");
      const sliced = buf.subarray(buf.byteLength - this.maxBytes).toString("utf8");
      this.droppedBytes += buf.byteLength - this.maxBytes;
      this.chunks[0] = sliced;
      this.totalBytes = Buffer.byteLength(sliced, "utf8");
    }
  }

  read(): { text: string; droppedBytes: number } {
    return {
      text: this.chunks.join(""),
      droppedBytes: this.droppedBytes,
    };
  }
}

async function readStreamWithCap(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number
): Promise<{ text: string; truncated: boolean }> {
  if (!stream) return { text: "", truncated: false };
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let total = 0;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      parts.push(decoder.decode(value, { stream: true }));
      if (total > maxBytes * 4) {
        // Prevent unbounded memory usage on huge outputs; keep draining only up to cap
        const combined = parts.join("") + decoder.decode();
        const capped = truncateText(combined, maxBytes);
        reader.cancel().catch(() => undefined);
        return { text: capped.text, truncated: true };
      }
    }
    parts.push(decoder.decode());
    return truncateText(parts.join(""), maxBytes);
  } finally {
    reader.releaseLock();
  }
}

export interface BackgroundProcessInfo {
  id: string;
  pid: number;
  command: string;
  cwd: string;
  startedAt: string;
  status: "running" | "exited" | "killed";
  exitCode: number | null;
  endedAt: string | null;
}

interface BackgroundProcessRecord extends BackgroundProcessInfo {
  proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  stdout: OutputRingBuffer;
  stderr: OutputRingBuffer;
}

export interface ShellSessionInfo {
  id: string;
  name: string;
  pid: number;
  shell: string;
  cwd: string;
  createdAt: string;
  lastUsedAt: string;
  alive: boolean;
}

interface ShellSessionRecord extends ShellSessionInfo {
  proc: Bun.Subprocess<"pipe", "pipe", "pipe">;
  stdoutReader: NodeWebReader<Uint8Array<ArrayBuffer>>;
  stdoutBuffer: string;
  stderr: OutputRingBuffer;
  decoder: TextDecoder;
  queue: Promise<unknown>;
}

export interface RunCommandOptions {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  shell?: string;
  background?: boolean;
}

export interface RunCommandResult {
  mode: "foreground" | "background";
  exitCode?: number | null;
  timedOut?: boolean;
  durationMs?: number;
  stdout?: string;
  stderr?: string;
  truncated?: boolean;
  process?: BackgroundProcessInfo;
}

export class TerminalManager {
  private readonly backgroundProcesses = new Map<string, BackgroundProcessRecord>();
  private readonly sessions = new Map<string, ShellSessionRecord>();

  constructor(private readonly config: Config) {}

  private resolveTimeout(timeoutMs?: number): number {
    const requested = timeoutMs ?? this.config.defaultTimeoutMs;
    return Math.min(Math.max(requested, 100), this.config.maxTimeoutMs);
  }

  private resolveEnv(extra?: Record<string, string>): Record<string, string> {
    const merged: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) merged[k] = v;
    }
    if (extra) {
      Object.assign(merged, extra);
    }
    return merged;
  }

  private pumpStream(
    stream: ReadableStream<Uint8Array> | null,
    buffer: OutputRingBuffer
  ): void {
    if (!stream) return;
    const reader = stream.getReader();
    const decoder = new TextDecoder();

    (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer.append(decoder.decode(value, { stream: true }));
        }
        const tail = decoder.decode();
        if (tail) buffer.append(tail);
      } catch {
        // Process closed or stream errored
      } finally {
        reader.releaseLock();
      }
    })();
  }

  async runCommand(options: RunCommandOptions): Promise<RunCommandResult> {
    const shell = options.shell || this.config.defaultShell;
    const cwd = options.cwd || process.cwd();
    const env = this.resolveEnv(options.env);

    if (options.background) {
      const proc = Bun.spawn([shell, "-c", options.command], {
        cwd,
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });

      const id = shortId("proc");
      const record: BackgroundProcessRecord = {
        id,
        pid: proc.pid,
        command: options.command,
        cwd,
        startedAt: new Date().toISOString(),
        status: "running",
        exitCode: null,
        endedAt: null,
        proc,
        stdout: new OutputRingBuffer(this.config.maxOutputBytes),
        stderr: new OutputRingBuffer(this.config.maxOutputBytes),
      };

      this.backgroundProcesses.set(id, record);
      this.pumpStream(proc.stdout, record.stdout);
      this.pumpStream(proc.stderr, record.stderr);

      proc.exited.then((code) => {
        if (record.status === "running") {
          record.status = "exited";
        }
        record.exitCode = code;
        record.endedAt = new Date().toISOString();
      });

      return {
        mode: "background",
        process: this.toProcessInfo(record),
      };
    }

    const timeoutMs = this.resolveTimeout(options.timeoutMs);
    const start = performance.now();
    const proc = Bun.spawn([shell, "-c", options.command], {
      cwd,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill("SIGTERM");
        setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {
            // Already exited
          }
        }, 1500).unref();
      } catch {
        // Already exited
      }
    }, timeoutMs);

    try {
      const [stdoutRes, stderrRes, exitCode] = await Promise.all([
        readStreamWithCap(proc.stdout, this.config.maxOutputBytes),
        readStreamWithCap(proc.stderr, this.config.maxOutputBytes),
        proc.exited,
      ]);

      return {
        mode: "foreground",
        exitCode,
        timedOut,
        durationMs: Math.round(performance.now() - start),
        stdout: stdoutRes.text,
        stderr: stderrRes.text,
        truncated: stdoutRes.truncated || stderrRes.truncated,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private toProcessInfo(record: BackgroundProcessRecord): BackgroundProcessInfo {
    return {
      id: record.id,
      pid: record.pid,
      command: record.command,
      cwd: record.cwd,
      startedAt: record.startedAt,
      status: record.status,
      exitCode: record.exitCode,
      endedAt: record.endedAt,
    };
  }

  listProcesses(): BackgroundProcessInfo[] {
    return Array.from(this.backgroundProcesses.values()).map((r) => this.toProcessInfo(r));
  }

  getProcessOutput(id: string): {
    info: BackgroundProcessInfo;
    stdout: string;
    stderr: string;
    stdoutDroppedBytes: number;
    stderrDroppedBytes: number;
  } {
    const record = this.backgroundProcesses.get(id);
    if (!record) {
      throw new Error(`Background process not found: ${id}`);
    }
    const out = record.stdout.read();
    const err = record.stderr.read();
    return {
      info: this.toProcessInfo(record),
      stdout: out.text,
      stderr: err.text,
      stdoutDroppedBytes: out.droppedBytes,
      stderrDroppedBytes: err.droppedBytes,
    };
  }

  killProcess(id: string, signal: "SIGTERM" | "SIGKILL" | "SIGINT" = "SIGTERM"): BackgroundProcessInfo {
    const record = this.backgroundProcesses.get(id);
    if (!record) {
      throw new Error(`Background process not found: ${id}`);
    }
    if (record.status === "running") {
      record.status = "killed";
      record.endedAt = new Date().toISOString();
      try {
        record.proc.kill(signal);
      } catch {
        // Already exited
      }
    }
    return this.toProcessInfo(record);
  }

  private toSessionInfo(record: ShellSessionRecord): ShellSessionInfo {
    return {
      id: record.id,
      name: record.name,
      pid: record.pid,
      shell: record.shell,
      cwd: record.cwd,
      createdAt: record.createdAt,
      lastUsedAt: record.lastUsedAt,
      alive: record.alive,
    };
  }

  sessionCreate(options?: {
    name?: string;
    cwd?: string;
    shell?: string;
    env?: Record<string, string>;
  }): ShellSessionInfo {
    const shell = options?.shell || this.config.defaultShell;
    const cwd = options?.cwd || os.homedir();
    const id = shortId("sess");
    const name = options?.name?.trim() || id;

    const proc = Bun.spawn([shell], {
      cwd,
      env: this.resolveEnv(options?.env),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });

    const record: ShellSessionRecord = {
      id,
      name,
      pid: proc.pid,
      shell,
      cwd,
      createdAt: new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
      alive: true,
      proc,
      stdoutReader: proc.stdout.getReader(),
      stdoutBuffer: "",
      stderr: new OutputRingBuffer(this.config.maxOutputBytes),
      decoder: new TextDecoder(),
      queue: Promise.resolve(),
    };

    this.pumpStream(proc.stderr, record.stderr);
    proc.exited.then(() => {
      record.alive = false;
    });

    this.sessions.set(id, record);
    return this.toSessionInfo(record);
  }

  sessionList(): ShellSessionInfo[] {
    return Array.from(this.sessions.values()).map((r) => this.toSessionInfo(r));
  }

  sessionClose(id: string): { closed: boolean; id: string } {
    const record = this.sessions.get(id);
    if (!record) {
      throw new Error(`Session not found: ${id}`);
    }
    record.alive = false;
    try {
      record.proc.stdin.end();
    } catch {
      // Ignore
    }
    try {
      record.proc.kill("SIGTERM");
    } catch {
      // Ignore
    }
    this.sessions.delete(id);
    return { closed: true, id };
  }

  sessionExec(
    id: string,
    command: string,
    timeoutMs?: number
  ): Promise<{
    sessionId: string;
    exitCode: number;
    cwd: string;
    stdout: string;
    stderr: string;
    durationMs: number;
    truncated: boolean;
  }> {
    const record = this.sessions.get(id);
    if (!record) {
      return Promise.reject(new Error(`Session not found: ${id}`));
    }
    if (!record.alive) {
      return Promise.reject(new Error(`Session ${id} is no longer alive.`));
    }

    const run = async () => {
      const start = performance.now();
      const effectiveTimeout = this.resolveTimeout(timeoutMs);
      const token = randomBytes(8).toString("hex");
      const marker = `__MCP_DONE_${token}__`;
      const stderrBefore = record.stderr.read().text;

      // Run command, then emit marker with exit status and cwd (POSIX bash/sh/zsh vs fish)
      const isFish = /(?:^|\/)fish$/.test(record.shell);
      const wrapped = isFish
        ? `${command}\nset __mcp_rc $status\nprintf '\\n${marker}:%d:%s\\n' $__mcp_rc "$PWD"\n`
        : `${command}\n__mcp_rc=$?\nprintf '\\n${marker}:%d:%s\\n' "$__mcp_rc" "$PWD"\n`;
      record.proc.stdin.write(wrapped);
      await record.proc.stdin.flush();

      const markerRegex = new RegExp(`\\n?${marker}:(-?\\d+):([^\\n]*)\\n`);
      let timer: ReturnType<typeof setTimeout> | undefined;

      const waitPromise = (async () => {
        while (true) {
          const match = record.stdoutBuffer.match(markerRegex);
          if (match && match.index !== undefined) {
            const output = record.stdoutBuffer.slice(0, match.index);
            record.stdoutBuffer = record.stdoutBuffer.slice(match.index + match[0].length);
            const exitCode = Number.parseInt(match[1] ?? "0", 10);
            const cwd = (match[2] ?? record.cwd).trim();
            record.cwd = cwd || record.cwd;
            record.lastUsedAt = new Date().toISOString();
            return { output, exitCode, cwd };
          }

          const { value, done } = await record.stdoutReader.read();
          if (done) {
            record.alive = false;
            throw new Error(`Session ${id} terminated unexpectedly while executing command.`);
          }
          record.stdoutBuffer += record.decoder.decode(value, { stream: true });
        }
      })();

      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          record.alive = false;
          try {
            record.proc.kill("SIGKILL");
          } catch {
            // Ignore
          }
          this.sessions.delete(id);
          reject(
            new Error(
              `Session ${id} command timed out after ${effectiveTimeout}ms (session was terminated).`
            )
          );
        }, effectiveTimeout);
      });

      try {
        const result = await Promise.race([waitPromise, timeoutPromise]);
        const stderrAfter = record.stderr.read().text;
        const newStderr = stderrAfter.startsWith(stderrBefore)
          ? stderrAfter.slice(stderrBefore.length)
          : stderrAfter;

        const outCap = truncateText(result.output, this.config.maxOutputBytes);
        const errCap = truncateText(newStderr, this.config.maxOutputBytes);

        return {
          sessionId: id,
          exitCode: result.exitCode,
          cwd: result.cwd,
          stdout: outCap.text,
          stderr: errCap.text,
          durationMs: Math.round(performance.now() - start),
          truncated: outCap.truncated || errCap.truncated,
        };
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    const next = record.queue.then(run, run);
    record.queue = next.catch(() => undefined);
    return next;
  }

  shutdown(): void {
    for (const id of this.sessions.keys()) {
      try {
        this.sessionClose(id);
      } catch {
        // Ignore
      }
    }
    for (const id of this.backgroundProcesses.keys()) {
      try {
        this.killProcess(id, "SIGTERM");
      } catch {
        // Ignore
      }
    }
  }
}
