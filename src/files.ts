import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { promisify } from "node:util";
import { HOME_DIR } from "./chrome.js";

const execFileAsync = promisify(execFile);

export function extensionOf(file: string): string {
  const head = Buffer.alloc(12);
  const fd = openSync(file, "r");
  try {
    readSync(fd, head, 0, 12, 0);
  } finally {
    closeSync(fd);
  }
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return ".jpeg";
  if (head[0] === 0x89 && head.subarray(1, 4).toString("latin1") === "PNG") return ".png";
  if (head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP") return ".webp";
  if (head.subarray(4, 8).toString("latin1") === "ftyp") return ".mp4";
  if (head.subarray(0, 4).toString("latin1") === "GIF8") return ".gif";
  if (head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) return ".zip";
  return ".bin";
}

function listFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full));
    else if (entry.isFile() && !entry.name.startsWith(".")) out.push(full);
  }
  return out;
}

export async function extractZip(zip: string, dest: string): Promise<string[]> {
  mkdirSync(dest, { recursive: true });
  try {
    await execFileAsync("tar", ["-xf", zip, "-C", dest]);
  } catch {
    await execFileAsync("unzip", ["-oq", zip, "-d", dest]);
  }
  return listFilesRecursive(dest);
}

export async function unpackTakes(zip: string, targetStem: string): Promise<string[]> {
  const work = mkdtempSync(join(tmpdir(), "ffm-takes-"));
  try {
    const takes = (await extractZip(zip, work)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const out: string[] = [];
    for (const [i, p] of takes.entries()) {
      const dest = `${targetStem}${i ? `-v${i + 1}` : ""}${extensionOf(p)}`;
      moveFile(p, dest);
      out.push(dest);
    }
    moveFile(zip, `${targetStem}-takes.zip`);
    if (!out.length) throw new Error("Flow returned an empty ZIP archive.");
    return out;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// Handles cross-device moves cleanly on Windows/Linux/macOS.
export function moveFile(src: string, dest: string): void {
  try {
    renameSync(src, dest);
  } catch {
    copyFileSync(src, dest);
    rmSync(src, { force: true });
  }
}

export function sha256Short(filePath: string): string {
  const hash = createHash("sha256");
  hash.update(readFileSync(filePath));
  return hash.digest("hex").slice(0, 12);
}

export function isVideoPath(filePath: string): boolean {
  return /\.(mp4|webm|mov|mkv)$/i.test(extname(filePath));
}

export async function extractVideoFrame(videoPath: string, at: "first" | "last" | number): Promise<string> {
  if (!existsSync(videoPath)) throw new Error(`Video not found: ${videoPath}`);
  const work = mkdtempSync(join(tmpdir(), "ffm-frame-"));
  const out = join(work, "frame.png");
  const args =
    at === "first"
      ? ["-y", "-i", videoPath, "-frames:v", "1", out]
      : at === "last"
        ? ["-y", "-sseof", "-0.1", "-i", videoPath, "-update", "1", "-frames:v", "1", out]
        : ["-y", "-ss", String(at), "-i", videoPath, "-frames:v", "1", out];
  await execFileAsync("ffmpeg", args, { maxBuffer: 8 * 1024 * 1024 });
  if (!existsSync(out) || statSync(out).size === 0) {
    throw new Error(`ffmpeg failed to extract frame (${String(at)}) from ${videoPath}`);
  }
  return out;
}

// Persistent SHA-256 -> Flow asset name cache per project to eliminate duplicate uploads.
interface CacheEntry {
  assetName: string;
  mediaId?: string;
  uploadedAt: string;
}

const CACHE_FILE = join(HOME_DIR, "uploads-cache.json");

export class UploadCache {
  private data: Record<string, CacheEntry> = {};

  constructor() {
    this.load();
  }

  private load(): void {
    try {
      if (existsSync(CACHE_FILE)) {
        this.data = JSON.parse(readFileSync(CACHE_FILE, "utf8")) as Record<string, CacheEntry>;
      }
    } catch {
      this.data = {};
    }
  }

  private save(): void {
    mkdirSync(HOME_DIR, { recursive: true });
    writeFileSync(CACHE_FILE, JSON.stringify(this.data, null, 2));
  }

  private key(projectId: string, hash: string): string {
    return `${projectId}:${hash}`;
  }

  get(projectId: string, hash: string): CacheEntry | undefined {
    return this.data[this.key(projectId, hash)];
  }

  set(projectId: string, hash: string, entry: CacheEntry): void {
    this.data[this.key(projectId, hash)] = entry;
    this.save();
  }

  delete(projectId: string, hash: string): void {
    const k = this.key(projectId, hash);
    if (k in this.data) {
      delete this.data[k];
      this.save();
    }
  }
}
