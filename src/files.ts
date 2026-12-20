import { mkdir, readdir, readFile, stat, writeFile, appendFile } from "node:fs/promises";
import path from "node:path";
import { truncateText } from "./terminal";

export interface ReadFileOptions {
  filePath: string;
  startLine?: number;
  endLine?: number;
  maxBytes: number;
}

export async function readFileTool(options: ReadFileOptions): Promise<{
  path: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  content: string;
  truncated: boolean;
}> {
  const resolved = path.resolve(options.filePath);
  const raw = await readFile(resolved, "utf8");
  const lines = raw.split(/\r?\n/);
  const totalLines = lines.length;

  const start = Math.max(1, options.startLine ?? 1);
  const end = Math.min(totalLines, options.endLine ?? totalLines);

  if (start > totalLines) {
    return {
      path: resolved,
      totalLines,
      startLine: start,
      endLine: end,
      content: "",
      truncated: false,
    };
  }

  const slice = lines.slice(start - 1, end).join("\n");
  const capped = truncateText(slice, options.maxBytes);

  return {
    path: resolved,
    totalLines,
    startLine: start,
    endLine: end,
    content: capped.text,
    truncated: capped.truncated,
  };
}

export interface WriteFileOptions {
  filePath: string;
  content: string;
  append?: boolean;
}

export async function writeFileTool(options: WriteFileOptions): Promise<{
  path: string;
  bytesWritten: number;
  mode: "write" | "append";
}> {
  const resolved = path.resolve(options.filePath);
  await mkdir(path.dirname(resolved), { recursive: true });

  if (options.append) {
    await appendFile(resolved, options.content, "utf8");
  } else {
    await writeFile(resolved, options.content, "utf8");
  }

  return {
    path: resolved,
    bytesWritten: Buffer.byteLength(options.content, "utf8"),
    mode: options.append ? "append" : "write",
  };
}

export interface EditFileOptions {
  filePath: string;
  target: string;
  replacement: string;
  replaceAll?: boolean;
}

export async function editFileTool(options: EditFileOptions): Promise<{
  path: string;
  replacements: number;
}> {
  const resolved = path.resolve(options.filePath);
  const content = await readFile(resolved, "utf8");

  if (!options.target) {
    throw new Error("target must be a non-empty string.");
  }

  if (!content.includes(options.target)) {
    throw new Error(`Target text not found in ${resolved}`);
  }

  let updated: string;
  let replacements: number;

  if (options.replaceAll) {
    const parts = content.split(options.target);
    replacements = parts.length - 1;
    updated = parts.join(options.replacement);
  } else {
    const idx = content.indexOf(options.target);
    updated =
      content.slice(0, idx) +
      options.replacement +
      content.slice(idx + options.target.length);
    replacements = 1;
  }

  await writeFile(resolved, updated, "utf8");
  return {
    path: resolved,
    replacements,
  };
}

export interface ListDirEntry {
  name: string;
  type: "file" | "dir" | "symlink" | "other";
  size: number;
  modifiedAt: string;
}

export async function listDirTool(dirPath: string): Promise<{
  path: string;
  entries: ListDirEntry[];
}> {
  const resolved = path.resolve(dirPath);
  const dirents = await readdir(resolved, { withFileTypes: true });
  const entries: ListDirEntry[] = [];

  for (const dirent of dirents) {
    const fullPath = path.join(resolved, dirent.name);
    let size = 0;
    let modifiedAt = "";
    try {
      const info = await stat(fullPath);
      size = info.size;
      modifiedAt = info.mtime.toISOString();
    } catch {
      // Broken symlink or permission denied
    }

    let type: ListDirEntry["type"] = "other";
    if (dirent.isDirectory()) type = "dir";
    else if (dirent.isFile()) type = "file";
    else if (dirent.isSymbolicLink()) type = "symlink";

    entries.push({ name: dirent.name, type, size, modifiedAt });
  }

  entries.sort((a, b) => {
    if (a.type === "dir" && b.type !== "dir") return -1;
    if (a.type !== "dir" && b.type === "dir") return 1;
    return a.name.localeCompare(b.name);
  });

  return {
    path: resolved,
    entries,
  };
}
