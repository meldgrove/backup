import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdir, open, rename, rm, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { outlineStateDir, type FetchFailure, type OutlineItem, type OutlineSource } from "./outline";

/** Lines written to a spool file at once. */
const FLUSH_BYTES = 1 << 20;

export type ChunkLimits = { max: number; min: number; divisor: number };

/** A file holds at most `max` lines, and ends early (after `min`) at a line whose ID's hash is a multiple of `divisor`. */
export function chunkLimits(max: number): ChunkLimits {
  return { max, min: Math.max(1, Math.floor(max / 5)), divisor: Math.max(1, Math.round((max * 2) / 5)) };
}

const idHash = (id: string) => createHash("sha256").update(id).digest().readUInt32BE(0);

/** Writes lines, in the order of their IDs, into files of the spool; each file's hash is its version. */
export class ChunkWriter {
  readonly items: OutlineItem[] = [];
  lines = 0;
  private handle: FileHandle | null = null;
  private file = "";
  private hash = createHash("sha256");
  private size = 0;
  private count = 0;
  private buffer: string[] = [];
  private buffered = 0;

  constructor(
    private readonly spool: string,
    private readonly folder: string,
    private readonly prefix: string,
    private readonly limits: ChunkLimits,
  ) {}

  async add(id: string, line: string) {
    if (!this.handle) {
      this.file = `${this.folder}/${this.prefix}-${id}.ndjson`;
      const target = path.join(this.spool, this.file);
      await mkdir(path.dirname(target), { recursive: true });
      this.handle = await open(target, "w");
    }
    const text = `${line}\n`;
    const bytes = Buffer.byteLength(text);
    this.hash.update(text);
    this.size += bytes;
    this.count += 1;
    this.lines += 1;
    this.buffer.push(text);
    this.buffered += bytes;
    if (this.buffered >= FLUSH_BYTES) await this.flush();
    const { max, min, divisor } = this.limits;
    if (this.count >= max || (this.count >= min && idHash(id) % divisor === 0)) await this.end();
  }

  /** Writes the buffered lines, every byte: a write may take fewer than it was given. */
  private async flush() {
    if (this.buffer.length === 0) return;
    const data = Buffer.from(this.buffer.join(""));
    for (let offset = 0; offset < data.length;) {
      const { bytesWritten } = await this.handle!.write(data, offset, data.length - offset);
      if (bytesWritten <= 0) throw new Error("A spool file could not be written");
      offset += bytesWritten;
    }
    this.buffer = [];
    this.buffered = 0;
  }

  private async end() {
    if (!this.handle) return;
    await this.flush();
    await this.handle.close();
    this.handle = null;
    this.items.push({ path: this.file, version: this.hash.digest("hex"), size: this.size, modTime: null });
    this.hash = createHash("sha256");
    this.size = 0;
    this.count = 0;
  }

  async finish(): Promise<OutlineItem[]> {
    await this.end();
    return this.items;
  }

  /** Closes an open file after a failure; what was written stays in the spool, unlisted. */
  async discard() {
    await this.handle?.close().catch(() => undefined);
    this.handle = null;
  }
}

/** A small file of the export, held in memory; its version is its content's hash. */
export function exportFile(file: string, value: unknown): OutlineItem {
  const content = `${JSON.stringify(value, null, 2)}\n`;
  return {
    path: file,
    version: createHash("sha256").update(content).digest("hex"),
    size: Buffer.byteLength(content),
    modTime: null,
    content,
  };
}

/** Where `list` writes the records for `fetch`: beside the copy, never in it. */
export const spoolDir = (sourceId: string) => path.join(outlineStateDir(sourceId), "spool");

/** Move only changed files into the copy and discard the rest after the run. */
export function spoolFiles(spool: string, signal: AbortSignal): Pick<OutlineSource, "fetch" | "close"> {
  return {
    async fetch(batch, root) {
      const failures: FetchFailure[] = [];
      for (const item of batch) {
        signal.throwIfAborted();
        const from = path.join(spool, item.path);
        const target = path.join(root, item.path);
        await mkdir(path.dirname(target), { recursive: true });
        try {
          await rename(from, target);
          continue;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT") {
            failures.push({ path: item.path, message: "not in this run's export" });
            continue;
          }
          if (code !== "EXDEV") throw error;
        }
        // The spool is on another file system: a copy under a temporary name first.
        const temporary = `${target}.${randomBytes(4).toString("hex")}.part`;
        try {
          await copyFile(from, temporary);
          await rename(temporary, target);
          await rm(from, { force: true });
        } catch (error) {
          await rm(temporary, { force: true });
          if (signal.aborted) throw error;
          failures.push({ path: item.path, message: "could not be moved into the local copy" });
        }
      }
      return failures;
    },

    async close() {
      await rm(spool, { recursive: true, force: true });
    },
  };
}
