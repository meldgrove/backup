import { once } from "node:events";
import {
  closeSync,
  createReadStream,
  createWriteStream,
  ftruncateSync,
  futimesSync,
  lstatSync,
  openSync,
  opendirSync,
  rmdirSync,
  rmSync,
  utimesSync,
  type Stats,
} from "node:fs";
import { lstat, mkdir, readdir, rename, rm, statfs, writeFile } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { RunStats } from "@backup/shared/api/runs";
import { config } from "../config";
import {
  backupOutlineDirectory,
  forgetSnapshots,
  listSnapshots,
  partialTag,
  publishSnapshot,
  sourceTag,
  type BackupResult,
  type Repository,
} from "../restic/restic";
import { sizeText, type SkipRules } from "./skip";

/*
 * The local copy of a source backed up by the worker is an outline:
 * every file of its last snapshot is there with its
 * size and time, but without its content (an empty, sparse file). Each run:
 *
 *   1. lists the source, leaves out the files its settings skip, and
 *      compares the rest with the manifest: the files of the last snapshot
 *      (the parent), each with its version, size and time;
 *   2. downloads only what is new or changed, in parts that fit the data
 *      volume;
 *   3. backs up the copy with restic against the parent: restic takes each
 *      file whose size and time match the parent from it, without reading;
 *   4. checks that restic read only files with content, and otherwise
 *      forgets the snapshot and fails, so a snapshot never holds zeros for a
 *      file;
 *   5. empties the downloaded files again.
 *
 * The copy thus needs room for one part, not for the source. Between parts
 * (a first backup of a large source), snapshots with the tag `partial:<id>`
 * hold what came so far; the run forgets them once its snapshot is saved.
 *
 * The manifest is the truth about the outline: each entry's file is in the
 * parent snapshot with that size and time. An entry is added only after a
 * snapshot holds its file; removing one is always safe (the file is
 * downloaded again). A downloaded file never has the size and time of the
 * parent's version of it: restic would keep that version without reading.
 */

/** A file of the source, as the source lists it. */
export type OutlineItem = {
  /** Its path in the copy, "/"-separated. */
  path: string;
  /** Changes whenever its content changes: size and time, a message ID, a hash. */
  version: string;
  /** Its size, when known (for planning parts). */
  size: number | null;
  /** Its time in the backup; null: the time it was downloaded. */
  modTime: Date | null;
  /** Content the source already holds (an export): written as is, nothing to download. */
  content?: string | Buffer;
};

export type Listing = {
  items: OutlineItem[];
  /** Folders to keep in the copy even when empty. */
  directories?: string[];
  /** Files whose state is unknown (their listing failed): they stay as they are. */
  keep?: (path: string) => boolean;
  warnings?: string[];
  /** Lines for the run's log. */
  errors?: string[];
};

/** A file that could not be downloaded; `path` null when the source could not say which. */
export type FetchFailure = { path: string | null; message: string };

export type OutlineSource = {
  /**
   * What the source holds now; throws when it cannot say (a run never saves an
   * outdated copy as current). `previous`: each file of the last snapshot with
   * its version, so that a source can skip reading what did not change.
   */
  list(previous: ReadonlyMap<string, string>): Promise<Listing>;
  /**
   * Downloads the items to `root`/path, each completely or not at all (a
   * temporary name first). Returns what failed; throws when the source
   * failed as a whole.
   */
  fetch(items: OutlineItem[], root: string): Promise<FetchFailure[]>;
  /** Bytes assumed for an item of unknown size, when planning parts. */
  unknownSize?: number;
  /** Removes what `list` set aside for `fetch`; called once the backup ends, also when it failed. */
  close?(): Promise<void>;
  /**
   * Files and folders the source's settings skip: never downloaded, and gone
   * from the copy, so the next snapshot no longer holds them.
   */
  skip?: SkipRules | null;
  /**
   * Parts take the downloads in the listing's order, not sorted by path: a
   * source that lists its items taking turns (Gmail's mailboxes) gets every
   * part from all of them.
   */
  keepOrder?: boolean;
};

export type OutlineResult = {
  snapshotId: string;
  stats: RunStats;
  warnings: string[];
  /** Lines for the run's log. */
  errors: string[];
};

/** Where the source's local copy lives: the folder restic backs up. */
export function stagingDir(sourceId: string) {
  return path.resolve(config().DATA_DIR, "staging", sourceId);
}

/** The copy's manifest, beside the copy (never in it). */
export function outlineStateDir(sourceId: string) {
  return path.resolve(config().DATA_DIR, "outline", sourceId);
}

/** Removes a source's copy and its manifest. */
export async function removeOutline(sourceId: string) {
  await rm(stagingDir(sourceId), { recursive: true, force: true });
  await rm(outlineStateDir(sourceId), { recursive: true, force: true });
}

export async function freeBytes(directory: string): Promise<number | null> {
  try {
    await mkdir(directory, { recursive: true });
    const stats = await statfs(directory);
    return stats.bavail * stats.bsize;
  } catch {
    return null;
  }
}

/** A name without the characters some file systems refuse, of any length. */
export function cleanName(label: string): string {
  return (
    label
      // eslint-disable-next-line no-control-regex -- control characters are what this removes
      .replace(/[\u0000-\u001f/\\:*?"<>|]+/g, " ")
      .replace(/\s+/g, " ")
      .replace(/^[.\s]+/, "")
  );
}

/** A folder name safe on every file system. */
export function folderName(label: string): string {
  // At most 100 characters and 200 bytes: a name in the copy holds 255 bytes, with room for " 2".
  let name = "";
  for (const char of cleanName(label)) {
    if (name.length + char.length > 100 || Buffer.byteLength(name + char) > 200) break;
    name += char;
  }
  return name.trim();
}

/** A path that stays inside the copy: no empty, `.` or `..` parts, none longer than a file name may be. */
export function isSafePath(item: string): boolean {
  if (!item || item.includes("\0")) return false;
  return item
    .split("/")
    .every((part) => part !== "" && part !== "." && part !== ".." && Buffer.byteLength(part) <= 255);
}

/* ---------- The manifest ---------- */

type Entry = { version: string; size: number; mtime: number };

type Manifest = {
  /** The snapshot the outline matches. */
  parent: string | null;
  repository: string;
  root: string;
  /** Snapshots with the partial tag may exist (forget them after the next snapshot). */
  partials: boolean;
  entries: Map<string, Entry>;
};

const MANIFEST_FORMAT = 1;
const manifestFile = (sourceId: string) => path.join(outlineStateDir(sourceId), "manifest.ndjson");

/** The manifest; null when there is none, "unreadable" when it is damaged. */
async function readManifest(sourceId: string): Promise<Manifest | null | "unreadable"> {
  const file = manifestFile(sourceId);
  try {
    await lstat(file);
  } catch {
    return null;
  }
  try {
    const lines = readline.createInterface({ input: createReadStream(file), crlfDelay: Infinity });
    let manifest: Manifest | null = null;
    for await (const line of lines) {
      if (!line) continue;
      if (!manifest) {
        const header = JSON.parse(line) as Partial<Omit<Manifest, "entries">> & { format?: number };
        if (header.format !== MANIFEST_FORMAT || typeof header.repository !== "string") return "unreadable";
        manifest = {
          parent: header.parent ?? null,
          repository: header.repository,
          root: header.root ?? "",
          partials: header.partials === true,
          entries: new Map(),
        };
        continue;
      }
      const [item, version, size, mtime] = JSON.parse(line) as [string, string, number, number];
      if (typeof item !== "string" || typeof size !== "number" || typeof mtime !== "number") {
        return "unreadable";
      }
      manifest.entries.set(item, { version: String(version), size, mtime });
    }
    return manifest ?? "unreadable";
  } catch {
    return "unreadable";
  }
}

/** Each file of the parent snapshot with its version, as the manifest lists them. */
export function previousVersions(manifest: {
  entries: ReadonlyMap<string, { version: string }>;
}): ReadonlyMap<string, string> {
  return new Map([...manifest.entries].map(([item, entry]) => [item, entry.version]));
}

/** Writes the manifest under a temporary name and renames it: a crash leaves the old one. */
async function writeManifest(sourceId: string, manifest: Manifest) {
  await mkdir(outlineStateDir(sourceId), { recursive: true });
  const file = manifestFile(sourceId);
  const temporary = `${file}.tmp`;
  const stream = createWriteStream(temporary, { flush: true });
  const { entries, ...header } = manifest;
  // In chunks: one write per line takes most of the time of a long list.
  let chunk = `${JSON.stringify({ format: MANIFEST_FORMAT, ...header })}\n`;
  for (const [item, entry] of entries) {
    chunk += `${JSON.stringify([item, entry.version, entry.size, entry.mtime])}\n`;
    if (chunk.length < 256 * 1024) continue;
    if (!stream.write(chunk)) await once(stream, "drain");
    chunk = "";
  }
  stream.end(chunk);
  await once(stream, "close");
  await rename(temporary, file);
}

/* ---------- Files ---------- */

/*
 * The copy can hold hundreds of thousands of files, and each run looks at
 * every one. A promise per call costs about ten times the call itself, so
 * the loops over the copy use the synchronous calls, in slices: between two
 * slices, the process does its other work (the web app, cancellations).
 */
const SLICE_MS = 10;

/** `if (slice.over()) await slice.next()` inside a loop of synchronous calls. */
function slices(signal: AbortSignal) {
  let end = performance.now() + SLICE_MS;
  return {
    over: () => performance.now() >= end,
    async next() {
      await nextTurn();
      signal.throwIfAborted();
      end = performance.now() + SLICE_MS;
    },
  };
}
type Slices = ReturnType<typeof slices>;

type LocalFile = { size: number; mtimeMs: number; blocks: number };

const localOf = (stats: Stats): LocalFile => ({
  size: stats.size,
  mtimeMs: stats.mtimeMs,
  blocks: stats.blocks,
});

/** The file is the entry's: its size and time (whole seconds, as set here). */
const matches = (local: LocalFile | undefined, entry: Entry) =>
  local !== undefined && local.size === entry.size && local.mtimeMs === entry.mtime * 1000;

/** Holds content: an empty file of this size would take no blocks. */
const hasContent = (local: LocalFile) => local.size === 0 || local.blocks > 0;

function statFile(file: string): LocalFile | undefined {
  try {
    const stats = lstatSync(file, { throwIfNoEntry: false });
    return stats?.isFile() ? localOf(stats) : undefined;
  } catch {
    return undefined;
  }
}

/** Times in whole seconds: Node sets fractions of a second inexactly, and restic compares to the nanosecond. */
const wholeSeconds = (ms: number) => Math.floor(ms / 1000);

/**
 * Empties a file, keeping its size and time: what restic compares with the
 * parent. Returns the file as it is then, or null when it is not the entry's.
 */
function empty(file: string, entry: Entry): LocalFile | null {
  const descriptor = openSync(file, "r+");
  try {
    ftruncateSync(descriptor, 0);
    ftruncateSync(descriptor, entry.size);
    futimesSync(descriptor, entry.mtime, entry.mtime);
  } finally {
    closeSync(descriptor);
  }
  const local = statFile(file);
  return local && matches(local, entry) ? local : null;
}

/** Puts back an entry's empty file (its download failed: the snapshot keeps the earlier version). */
async function restoreEmpty(file: string, entry: Entry): Promise<boolean> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "");
  return empty(file, entry) !== null;
}

/**
 * Walks the copy: `visit` decides for each file whether it stays (else it is
 * removed); folders that end up empty go unless wanted. Returns whether
 * `directory` is empty.
 */
async function sweep(
  directory: string,
  relative: string,
  visit: (item: string, local: LocalFile) => boolean,
  wanted: Set<string>,
  slice: Slices,
): Promise<boolean> {
  let isEmpty = true;
  const entries = opendirSync(directory, { bufferSize: 512 });
  try {
    for (let dirent = entries.readSync(); dirent; dirent = entries.readSync()) {
      if (slice.over()) await slice.next();
      const item = relative ? `${relative}/${dirent.name}` : dirent.name;
      const file = `${directory}/${dirent.name}`;
      if (dirent.isDirectory()) {
        const emptied = await sweep(file, item, visit, wanted, slice);
        if (emptied && !wanted.has(item)) rmdirSync(file);
        else isEmpty = false;
        continue;
      }
      const stats = dirent.isFile() ? lstatSync(file) : null;
      if (stats?.isFile() && visit(item, localOf(stats))) isEmpty = false;
      else rmSync(file, { force: true });
    }
  } finally {
    entries.closeSync();
  }
  return isEmpty;
}

/** The path, or a folder above it, is in `paths`. */
export function isWithin(item: string, paths: ReadonlySet<string>): boolean {
  if (paths.has(item)) return true;
  for (let slash = item.lastIndexOf("/"); slash > 0; slash = item.lastIndexOf("/", slash - 1)) {
    if (paths.has(item.slice(0, slash))) return true;
  }
  return false;
}

/* ---------- Parts ---------- */

/** Files downloaded before a snapshot, at most. */
const MAX_PART_ITEMS = 50_000;
const DEFAULT_UNKNOWN_SIZE = 10_000_000;

/**
 * Splits the downloads into parts of about `bytes` each (a larger file is a
 * part of its own), sorted by path unless the source keeps its order.
 */
export function planParts(
  items: OutlineItem[],
  bytes: number,
  {
    unknownSize = DEFAULT_UNKNOWN_SIZE,
    keepOrder = false,
  }: Pick<OutlineSource, "unknownSize" | "keepOrder"> = {},
) {
  const parts: OutlineItem[][] = [];
  let current: OutlineItem[] = [];
  let size = 0;
  const ordered = keepOrder
    ? items
    : [...items].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const item of ordered) {
    const itemSize =
      item.content !== undefined ? Buffer.byteLength(item.content) : (item.size ?? unknownSize);
    if (current.length > 0 && (size + itemSize > bytes || current.length >= MAX_PART_ITEMS)) {
      parts.push(current);
      current = [];
      size = 0;
    }
    current.push(item);
    size += itemSize;
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

/* ---------- The backup ---------- */

async function emptyCopy(root: string) {
  await rm(root, { recursive: true, force: true });
  await mkdir(root, { recursive: true });
}

/** Opens the manifest; starts a new one (and an empty copy) when it cannot be trusted. */
async function openManifest(
  sourceId: string,
  root: string,
  repository: Repository,
  log: (line: string) => Promise<void>,
  signal: AbortSignal,
): Promise<{ manifest: Manifest; adopt: boolean; leftovers: boolean }> {
  const fresh = (): Manifest => ({
    parent: null,
    repository: repository.url,
    root,
    partials: false,
    entries: new Map(),
  });
  const found = await readManifest(sourceId);
  if (found === null) {
    // No manifest: the copy, if any, is one from before outlines, with every file's content.
    // Nothing says whether an earlier run left parts behind either: the run looks for them.
    return { manifest: fresh(), adopt: (await readdir(root)).length > 0, leftovers: true };
  }
  let reason: string | null = null;
  let leftovers = found === "unreadable" || found.partials;
  if (found === "unreadable") reason = "The list of the local copy is damaged";
  else if (found.repository !== repository.url) reason = "The target changed";
  else if (found.root !== root) reason = "The data folder moved";
  else if (found.parent) {
    const snapshots = await listSnapshots(repository, [sourceTag(sourceId), partialTag(sourceId)], signal);
    if (!snapshots.some((snapshot) => snapshot.id === found.parent)) {
      reason = "The last snapshot is no longer in the repository";
    }
    // Also one the bucket did not list when an earlier run forgot its parts.
    leftovers ||= snapshots.some((snapshot) => snapshot.tags.includes(partialTag(sourceId)));
  }
  if (reason) {
    await log(`${reason}: downloading everything again`);
    await emptyCopy(root);
    // Parts of an earlier run may still be there: the run forgets them.
    const manifest = { ...fresh(), partials: true };
    await writeManifest(sourceId, manifest);
    return { manifest, adopt: false, leftovers: true };
  }
  return { manifest: found as Manifest, adopt: false, leftovers };
}

/** Removes the snapshots in between of earlier parts; a failure only costs space until the next run. */
async function forgetPartials(
  sourceId: string,
  repository: Repository,
  manifest: Manifest,
  log: (line: string) => Promise<void>,
  signal: AbortSignal,
) {
  try {
    const partials = await listSnapshots(repository, partialTag(sourceId), signal);
    await forgetSnapshots(
      repository,
      partials.map((snapshot) => snapshot.id),
      signal,
    );
    manifest.partials = false;
    await writeManifest(sourceId, manifest);
  } catch (error) {
    if (signal.aborted) throw error;
    await log(`The snapshots of earlier parts could not be removed yet: ${(error as Error).message}`);
  }
}

type BackupOptions = {
  sourceId: string;
  repository: Repository;
  source: OutlineSource;
  signal: AbortSignal;
  log: (line: string) => Promise<void>;
  /** Bytes to download before each snapshot; default: half the free space, at least 1 GB. */
  partBytes?: number;
};

/**
 * Backs up a source through its outline: downloads what changed, saves the
 * snapshot, empties the copy again. Throws when the source cannot be listed
 * or failed as a whole, or when restic read a file without content.
 */
export async function backupOutline(options: BackupOptions): Promise<OutlineResult> {
  try {
    return await backupThroughOutline(options);
  } finally {
    await options.source.close?.().catch(() => undefined);
  }
}

async function backupThroughOutline(options: BackupOptions): Promise<OutlineResult> {
  const { sourceId, repository, signal, log } = options;
  const root = stagingDir(sourceId);
  await mkdir(root, { recursive: true });
  const { manifest, adopt, leftovers } = await openManifest(sourceId, root, repository, log, signal);
  // The manifest keeps every file of the parent snapshot until a checked snapshot replaces it;
  // `entries` are those the copy still holds as they are there (empty, with their size and time).
  const entries = new Map(manifest.entries);

  const listing = await options.source.list(previousVersions(manifest));
  signal.throwIfAborted();
  const warnings = [...(listing.warnings ?? [])];
  const errors = [...(listing.errors ?? [])];
  const skip = options.source.skip ?? null;
  // A file the settings skip goes, also when its listing failed (its size is then unknown).
  const keep = (item: string) => (listing.keep?.(item) ?? false) && !skip?.file(item, null);

  // What the source holds now, by path.
  const items = new Map<string, OutlineItem>();
  let duplicates = 0;
  let unusual = 0;
  let skipped = 0;
  // Their size, when each one's is known (Notion's files have none before downloading).
  let skippedBytes: number | null = 0;
  for (const item of listing.items) {
    if (skip?.file(item.path, item.size)) {
      skipped += 1;
      skippedBytes = item.size === null || skippedBytes === null ? null : skippedBytes + item.size;
      continue;
    }
    if (!isSafePath(item.path)) {
      unusual += 1;
      if (unusual <= 20) errors.push(`${item.path}: skipped, a name the copy cannot hold`);
      continue;
    }
    if (items.has(item.path)) duplicates += 1;
    else items.set(item.path, item);
  }
  if (unusual > 0) warnings.push(`${unusual} item(s) skipped: names the copy cannot hold`);
  if (duplicates > 0) {
    warnings.push(`${duplicates} item(s) skipped: another item has the same name; rename them in the source`);
  }
  if (skipped > 0) {
    const size = skippedBytes === null ? "" : `, ${sizeText(skippedBytes)}`;
    await log(`Skipped ${skipped} file(s)${size}, as the source's settings say`);
  }

  const slice = slices(signal);
  // The copy as it is: files that are neither listed nor kept go (removed in the source, or left over).
  const local = new Map<string, LocalFile>();
  const wanted = new Set<string>();
  for (const directory of listing.directories ?? []) {
    if (!isSafePath(directory) || skip?.folder(directory)) continue;
    const parts = directory.split("/");
    for (let index = 1; index <= parts.length; index += 1) wanted.add(parts.slice(0, index).join("/"));
  }
  await sweep(
    root,
    "",
    (item, file) => {
      if (items.has(item) || (keep(item) && (entries.has(item) || (adopt && hasContent(file))))) {
        local.set(item, file);
        return true;
      }
      return false;
    },
    wanted,
    slice,
  );
  for (const [item, entry] of entries) {
    const stays = items.has(item) || keep(item);
    // A kept file that changed on disk can no longer be trusted: it is downloaded again once listed.
    if (!stays || (!items.has(item) && !matches(local.get(item), entry))) {
      entries.delete(item);
      if (stays) await rm(path.join(root, item), { force: true });
    }
  }
  for (const directory of wanted)
    await mkdir(path.join(root, directory), { recursive: true }).catch(() => {});

  // Unchanged files stay empty; files with content left by an interrupted run are emptied now.
  const downloads: OutlineItem[] = [];
  const adopted = new Map<string, Entry>();
  if (adopt) {
    // A copy from before outlines: kept files (their listing failed) stay, with an unknown version.
    for (const [item, file] of local) {
      if (slice.over()) await slice.next();
      if (items.has(item)) continue;
      const mtime = wholeSeconds(file.mtimeMs);
      utimesSync(path.join(root, item), mtime, mtime);
      adopted.set(item, { version: "", size: file.size, mtime });
    }
  }
  for (const item of items.values()) {
    if (slice.over()) await slice.next();
    const entry = entries.get(item.path);
    const file = local.get(item.path);
    if (entry && entry.version === item.version && matches(file, entry)) {
      if (file!.size > 0 && file!.blocks > 0 && !empty(path.join(root, item.path), entry)) {
        entries.delete(item.path);
        downloads.push(item);
      }
      continue;
    }
    // A copy from before outlines: a file whose size and time match the source's is taken as it is.
    if (
      adopt &&
      file &&
      hasContent(file) &&
      item.content === undefined &&
      (item.size !== null || item.modTime !== null) &&
      (item.size === null || item.size === file.size) &&
      // Within a millisecond: rclone's own test for whether that copy was current.
      (item.modTime === null || Math.abs(item.modTime.getTime() - file.mtimeMs) < 1)
    ) {
      const mtime = wholeSeconds(item.modTime?.getTime() ?? file.mtimeMs);
      utimesSync(path.join(root, item.path), mtime, mtime);
      adopted.set(item.path, { version: item.version, size: file.size, mtime });
      continue;
    }
    downloads.push(item);
  }

  // Files with content that wait for a later part go now: restic would read them before their part.
  for (const item of downloads) {
    const entry = entries.get(item.path);
    if (local.has(item.path) && !(entry && matches(local.get(item.path), entry))) {
      await rm(path.join(root, item.path), { force: true });
    }
  }

  const free = (await freeBytes(root)) ?? 0;
  const partBytes = options.partBytes ?? Math.max(1e9, Math.floor(free / 2));
  const parts = planParts(downloads, partBytes, options.source);
  if (parts.length === 0) parts.push([]);
  if (parts.length > 1) {
    await log(`Downloading ${downloads.length} file(s) in ${parts.length} parts, a snapshot after each`);
  } else if (downloads.length > 0) {
    await log(`Downloading ${downloads.length} new or changed file(s)`);
  }

  let failedCount = 0;
  let last: BackupResult | null = null;
  const totals = { bytesAdded: 0, filesNew: 0, filesChanged: 0 };
  /** Saves that snapshots with the partial tag may be left behind from now on. */
  const expectPartials = async () => {
    if (manifest.partials) return;
    manifest.partials = true;
    await writeManifest(sourceId, manifest);
  };
  for (const [index, part] of parts.entries()) {
    signal.throwIfAborted();
    const isLast = index === parts.length - 1;
    // Files with content in this part, and their entries once a snapshot holds them.
    const pending = new Map<string, Entry>(index === 0 ? adopted : []);

    // Before the first download: a run that stops from here on leaves files with content, which the
    // next run must not take for a copy from before outlines. While taking over such a copy, only
    // right before the snapshot: until then the next run must be able to take it over again.
    if (!adopt) await expectPartials();

    // A changed file's empty version goes first: a file there after the download has its new content.
    for (const item of part) {
      if (slice.over()) await slice.next();
      rmSync(path.join(root, item.path), { force: true });
    }
    const fetchable: OutlineItem[] = [];
    for (const item of part) {
      if (item.content === undefined) {
        fetchable.push(item);
        continue;
      }
      const file = path.join(root, item.path);
      try {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(`${file}.tmp-outline`, item.content);
        await rename(`${file}.tmp-outline`, file);
      } catch (error) {
        // The file system's error names the path (an address, a person's name): the run's error
        // and the logs get only its code (as its cause, the logs would show the path too).
        const code = (error as NodeJS.ErrnoException).code;
        // eslint-disable-next-line preserve-caught-error -- the cause names the path
        throw new Error(`Could not write a file into the copy${code ? ` (${code})` : ""}`);
      }
    }
    const failures = fetchable.length > 0 ? await options.source.fetch(fetchable, root) : [];
    signal.throwIfAborted();
    const failedPaths = new Map<string, string>();
    for (const failure of failures) {
      if (failure.path) failedPaths.set(failure.path, failure.message);
      else errors.push(failure.message);
    }
    for (const item of part) {
      if (slice.over()) await slice.next();
      const file = path.join(root, item.path);
      const found = statFile(file);
      if (found) {
        let mtime = wholeSeconds(item.modTime?.getTime() ?? found.mtimeMs);
        // Changed within the same second, with the same size: restic would keep the parent's version.
        const before = manifest.entries.get(item.path);
        if (before && before.size === found.size && before.mtime === mtime) mtime += 1;
        utimesSync(file, mtime, mtime);
        pending.set(item.path, { version: item.version, size: found.size, mtime });
        continue;
      }
      failedCount += 1;
      if (failedCount <= 100) {
        errors.push(`${item.path}: ${failedPaths.get(item.path) ?? "not downloaded"}`.slice(0, 500));
      }
      // The snapshot keeps the earlier version, if there is one.
      const entry = entries.get(item.path);
      if (entry && !(await restoreEmpty(file, entry))) {
        entries.delete(item.path);
        await rm(file, { force: true });
      }
    }

    // Each snapshot is saved as a part first, and becomes the source's only once checked: one
    // that a restart or a failed check leaves behind is forgotten with the parts.
    await expectPartials();
    await log(isLast ? "Saving the snapshot" : `Saving part ${index + 1} of ${parts.length}`);
    const read: string[] = [];
    const result = await backupOutlineDirectory(repository, {
      tag: partialTag(sourceId),
      directory: root,
      parent: manifest.parent,
      signal,
      onRead: (file) => {
        const item = file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file;
        if (!pending.has(item)) read.push(item);
      },
    });
    if (read.length > 0) {
      // restic read files that hold no content: the snapshot would hold zeros for them. The
      // outline no longer matches the parent, so it starts again: the next run downloads everything.
      await emptyCopy(root);
      await writeManifest(sourceId, { ...manifest, parent: null, entries: new Map() });
      // Should this fail, the next run forgets it with the parts.
      await forgetSnapshots(repository, [result.snapshotId], signal).catch(() => undefined);
      throw new Error(
        `restic read ${read.length} file(s) of the local copy that hold no content, so the snapshot was discarded; the next backup downloads everything again`,
      );
    }
    for (const [item, entry] of pending) entries.set(item, entry);
    // Files and folders restic could not read are not in the snapshot.
    const unreadable = new Set(
      result.unreadable
        .filter((file) => file.startsWith(`${root}/`))
        .map((file) => file.slice(root.length + 1)),
    );
    if (unreadable.size > 0) {
      // `entries` holds the pending files too, since just now.
      for (const known of entries.keys()) {
        if (!isWithin(known, unreadable)) continue;
        entries.delete(known);
        pending.delete(known);
        await rm(path.join(root, known), { force: true });
      }
    }
    const snapshotId = isLast
      ? await publishSnapshot(
          repository,
          result.snapshotId,
          partialTag(sourceId),
          sourceTag(sourceId),
          signal,
        )
      : result.snapshotId;
    // Without leftovers of an earlier run and with a single part, whose tag just changed, no
    // snapshot with the partial tag is left to look for.
    if (isLast && parts.length === 1 && !leftovers) manifest.partials = false;
    manifest.parent = snapshotId;
    manifest.entries = new Map(entries);
    await writeManifest(sourceId, manifest);
    errors.push(...result.errors.slice(0, 50));
    if (result.incomplete) warnings.push("Some files of the local copy could not be read");
    totals.bytesAdded += result.stats.bytesAdded ?? 0;
    totals.filesNew += result.stats.filesNew ?? 0;
    totals.filesChanged += result.stats.filesChanged ?? 0;
    last = { ...result, snapshotId };

    let sparse = true;
    for (const [item, entry] of pending) {
      if (slice.over()) await slice.next();
      const file = path.join(root, item);
      const emptied = empty(file, entry);
      if (!emptied) {
        entries.delete(item);
        rmSync(file, { force: true });
      } else if (entry.size > 0 && emptied.blocks > 0) sparse = false;
    }
    if (!sparse) await log("The data volume keeps no empty files sparse: the local copy takes room");
  }

  if (manifest.partials) await forgetPartials(sourceId, repository, manifest, log, signal);
  signal.throwIfAborted();
  if (failedCount > 0 && entries.size === 0) {
    // Not one file is saved (a key that may only list, a full disk): that is no backup.
    for (const error of errors.slice(0, 20)) await log(error);
    throw new Error(`None of ${failedCount} file(s) could be downloaded; see the run's log`);
  }
  if (failedCount > 0) {
    warnings.push(
      `${failedCount} file(s) could not be downloaded; the snapshot holds their earlier version, if any`,
    );
  }
  return {
    snapshotId: last!.snapshotId,
    stats: { ...last!.stats, ...totals },
    warnings: [...new Set(warnings)],
    errors,
  };
}
