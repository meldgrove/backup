import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import type { Retention } from "@backup/shared/api/schedule";
import type { RunStats } from "@backup/shared/api/runs";
import { config } from "../config";
import { logger } from "../logger";

/*
 * restic does the backup work: encryption, deduplication, compression,
 * snapshots, retention and integrity checks. This module runs the restic
 * program with the repository's settings in its environment (never in its
 * arguments, which other processes can read) and without the app's own
 * environment (database URL, secrets).
 */

/** Where restic stores and how it opens the repository. */
export type Repository = {
  /** e.g. s3:https://fsn1.your-objectstorage.com/bucket/prefix */
  url: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  password: string;
};

/**
 * Keep new snapshots independent of container names. Older snapshots may
 * have another host, so retention groups by source tag alone.
 */
export const SNAPSHOT_HOST = "meldgrove-backup";

export const sourceTag = (sourceId: string) => `source:${sourceId}`;
/**
 * The snapshots in between of a backup that downloads in several parts (its
 * first, for example): each holds the parts so far. Never a source's
 * snapshot; the backup forgets them once its snapshot is saved.
 */
export const partialTag = (sourceId: string) => `partial:${sourceId}`;
export const SELF_TAG = "source:self";

/** A failed restic command. `message` is safe to show admins (no secrets). */
export class ResticError extends Error {
  override name = "ResticError";
  constructor(
    message: string,
    readonly exitCode: number | null,
  ) {
    super(message);
  }
}

/** restic's exit codes (restic help): 3 = snapshot saved, some files not read; 10 = no repository; 11 = locked; 12 = wrong password. */
export const EXIT = {
  ok: 0,
  incomplete: 3,
  noRepository: 10,
  locked: 11,
  wrongPassword: 12,
  interrupted: 130,
};

export function repositoryUrl(target: { endpoint: string; bucket: string; prefix: string }): string {
  const endpoint = target.endpoint.replace(/\/+$/, "");
  return `s3:${endpoint}/${target.bucket}${target.prefix ? `/${target.prefix}` : ""}`;
}

function cacheDir() {
  return path.resolve(config().DATA_DIR, "cache");
}

/** The environment of a restic process: the repository and nothing of the app's own settings. */
export function resticEnv(repository: Repository, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: path.resolve(config().DATA_DIR),
    TZ: config().TZ,
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    RESTIC_REPOSITORY: repository.url,
    RESTIC_PASSWORD: repository.password,
    RESTIC_CACHE_DIR: cacheDir(),
    RESTIC_PROGRESS_FPS: "0.016",
    AWS_ACCESS_KEY_ID: repository.accessKeyId,
    AWS_SECRET_ACCESS_KEY: repository.secretAccessKey,
    ...(repository.region ? { AWS_DEFAULT_REGION: repository.region } : {}),
    ...extra,
  };
}

/** The last meaningful line restic wrote to stderr, without anything that looks like a secret. */
export function errorLine(stderr: string, fallback: string): string {
  const lines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/^(\{|repository [0-9a-f]+ opened|created restic repository)/.test(line));
  const line = lines.at(-1) ?? fallback;
  return redact(line).slice(0, 500);
}

/** Removes credentials from a message: URL user info, keys after "=", long base64 runs. */
export function redact(text: string): string {
  return text
    .replace(/(\w+:\/\/)[^/@\s]+@/g, "$1***@")
    .replace(/((?:password|secret|key|token)\s*[=:]\s*)\S+/gi, "$1***");
}

type RunOptions = {
  signal?: AbortSignal;
  /** Called for each stdout line (JSON messages with --json). */
  onLine?: (line: string) => void;
  /** Called for each stderr line (restic's JSON errors with --json). */
  onErrorLine?: (line: string) => void;
  /** Keep stdout (default: true; false for large outputs read through onLine). */
  collect?: boolean;
  env?: Record<string, string>;
};

type RunResult = { code: number | null; stdout: string; stderr: string };

function spawnRestic(repository: Repository, args: string[], env: Record<string, string> = {}) {
  return spawn(config().RESTIC_BINARY, args, {
    env: resticEnv(repository, env),
    stdio: ["pipe", "pipe", "pipe"],
  });
}

/**
 * Stops a restic process: SIGINT first (restic saves no snapshot and removes
 * its locks), SIGKILL after `killAfterMs`.
 */
function stop(child: ChildProcessWithoutNullStreams, killAfterMs = 30_000) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGINT");
  const timer = setTimeout(() => child.kill("SIGKILL"), killAfterMs);
  timer.unref();
  child.once("exit", () => clearTimeout(timer));
}

function collectOutput(child: ChildProcessWithoutNullStreams, options: RunOptions) {
  let stdout = "";
  let stderr = "";
  let partial = "";
  let partialError = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    if (options.collect !== false) stdout += chunk;
    if (options.onLine) {
      partial += chunk;
      const lines = partial.split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) options.onLine(line);
    }
  });
  child.stderr.on("data", (chunk: string) => {
    // Keep the end: the reason of a failure is in the last lines.
    stderr = (stderr + chunk).slice(-20_000);
    if (options.onErrorLine) {
      partialError += chunk;
      const lines = partialError.split("\n");
      partialError = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) options.onErrorLine(line);
    }
  });
  const done = new Promise<RunResult>((resolve, reject) => {
    let failure: Error | undefined;
    child.once("error", (error) => {
      failure = error;
    });
    child.once("close", (code) => {
      if (failure) return reject(failure);
      if (options.onLine && partial.trim()) options.onLine(partial);
      if (options.onErrorLine && partialError.trim()) options.onErrorLine(partialError);
      resolve({ code, stdout, stderr });
    });
  });
  return done;
}

/** Runs restic once and returns its exit code and output. Rejects only when restic cannot start. */
export async function runRestic(repository: Repository, args: string[], options: RunOptions = {}) {
  options.signal?.throwIfAborted();
  await mkdir(cacheDir(), { recursive: true });
  // An abort may come while the folder is made: never start restic after it.
  options.signal?.throwIfAborted();
  const child = spawnRestic(repository, args, options.env);
  child.stdin.end();
  const abort = () => stop(child);
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    return await collectOutput(child, options);
  } catch (error) {
    throw new ResticError(
      (error as NodeJS.ErrnoException).code === "ENOENT"
        ? "The restic program is not installed"
        : "restic could not start",
      null,
    );
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
}

async function runOrThrow(repository: Repository, args: string[], what: string, options: RunOptions = {}) {
  const result = await runRestic(repository, args, options);
  if (result.code !== 0) {
    throw new ResticError(
      `${what}: ${errorLine(result.stderr, `restic exited with ${result.code}`)}`,
      result.code,
    );
  }
  return result;
}

export type RepositoryProbe =
  | { state: "ready" }
  | { state: "missing" }
  | { state: "wrong_password" }
  | { state: "error"; message: string };

/** Whether a repository exists at the location and the password opens it. */
export async function probeRepository(
  repository: Repository,
  signal?: AbortSignal,
): Promise<RepositoryProbe> {
  const result = await runRestic(repository, ["cat", "config", "--no-lock"], {
    signal: signal ?? AbortSignal.timeout(120_000),
  });
  if (result.code === 0) return { state: "ready" };
  if (result.code === EXIT.noRepository) return { state: "missing" };
  if (result.code === EXIT.wrongPassword) return { state: "wrong_password" };
  return { state: "error", message: errorLine(result.stderr, "The repository could not be opened") };
}

export async function initRepository(repository: Repository) {
  await runOrThrow(repository, ["init"], "The repository could not be created", {
    signal: AbortSignal.timeout(300_000),
  });
}

/** restic's backup summary (`--json`, message_type summary). */
type Summary = {
  snapshot_id?: string;
  files_new?: number;
  files_changed?: number;
  data_added?: number;
  total_files_processed?: number;
  total_bytes_processed?: number;
};

export type BackupResult = {
  snapshotId: string;
  stats: RunStats;
  /** Items restic could not read (exit code 3): the snapshot exists without them. */
  incomplete: boolean;
  errors: string[];
  /** The paths of the items restic could not read. */
  unreadable: string[];
};

function statsOf(summary: Summary): RunStats {
  return {
    bytesProcessed: summary.total_bytes_processed ?? null,
    bytesAdded: summary.data_added ?? null,
    filesProcessed: summary.total_files_processed ?? null,
    filesNew: summary.files_new ?? null,
    filesChanged: summary.files_changed ?? null,
  };
}

/**
 * Reads restic's JSON messages of a backup: the summary and per-item errors.
 * `onRead` gets each file restic read (new or changed, with --verbose).
 */
function backupReader(onRead?: (file: string) => void) {
  let summary: Summary | null = null;
  const errors: string[] = [];
  const unreadable: string[] = [];
  return {
    onLine(line: string) {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (message.message_type === "summary") summary = message as Summary;
      if (
        onRead &&
        message.message_type === "verbose_status" &&
        (message.action === "new" || message.action === "modified") &&
        typeof message.item === "string" &&
        !message.item.endsWith("/")
      ) {
        onRead(message.item);
      }
      if (message.message_type === "error" && typeof message.item === "string") unreadable.push(message.item);
      if (message.message_type === "error" && errors.length < 200) {
        const error = message.error as { message?: unknown } | string | undefined;
        const text = typeof error === "string" ? error : String(error?.message ?? "unknown error");
        const item = typeof message.item === "string" ? `${message.item}: ` : "";
        errors.push(redact(`${item}${text}`).slice(0, 500));
      }
    },
    hasSnapshot: () => Boolean(summary?.snapshot_id),
    result(code: number | null, stderr: string): BackupResult {
      if ((code === 0 || code === EXIT.incomplete) && summary?.snapshot_id) {
        return {
          snapshotId: summary.snapshot_id,
          stats: statsOf(summary),
          incomplete: code === EXIT.incomplete,
          errors,
          unreadable,
        };
      }
      if (code === EXIT.interrupted) throw new ResticError("The backup was stopped", code);
      throw new ResticError(
        `The backup failed: ${errors.at(-1) ?? errorLine(stderr, `restic exited with ${code}`)}`,
        code,
      );
    },
  };
}

const backupArgs = (tag: string, lockWait = "30m") => [
  "backup",
  "--json",
  "--host",
  SNAPSHOT_HOST,
  "--tag",
  tag,
  // Another backup or the upkeep may hold the repository for a while.
  "--retry-lock",
  lockWait,
];

/**
 * Backs up a source's local copy, an outline (sources/outline.ts): with
 * `parent`, restic takes each file whose size and time match the parent
 * snapshot from it, without reading the file. Inode and ctime do not count:
 * emptying a file changes both. Without a parent, every file holds its
 * content and restic reads them all (it would otherwise pick a parent of its
 * own). `onRead` gets each file restic read.
 */
export async function backupOutlineDirectory(
  repository: Repository,
  options: {
    tag: string;
    directory: string;
    parent: string | null;
    onRead: (file: string) => void;
    signal?: AbortSignal;
  },
): Promise<BackupResult> {
  const reader = backupReader(options.onRead);
  const result = await runRestic(
    repository,
    [
      ...backupArgs(options.tag),
      "--verbose",
      "--ignore-inode",
      "--ignore-ctime",
      ...(options.parent ? ["--parent", options.parent] : ["--force"]),
      options.directory,
    ],
    { signal: options.signal, onLine: reader.onLine, onErrorLine: reader.onLine, collect: false },
  );
  return reader.result(result.code, result.stderr);
}

/**
 * Moves a snapshot from one tag to another. restic saves it anew under
 * another ID, which comes back.
 */
export async function publishSnapshot(
  repository: Repository,
  id: string,
  from: string,
  to: string,
  signal?: AbortSignal,
): Promise<string> {
  const result = await runOrThrow(
    repository,
    ["tag", "--json", "--retry-lock", "30m", "--add", to, "--remove", from, id],
    "The snapshot could not be tagged",
    { signal },
  );
  for (const line of result.stdout.split("\n")) {
    try {
      const message = JSON.parse(line) as { message_type?: unknown; new_snapshot_id?: unknown };
      if (message.message_type === "changed" && typeof message.new_snapshot_id === "string") {
        return message.new_snapshot_id;
      }
    } catch {
      // Not a JSON line.
    }
  }
  throw new ResticError("The snapshot could not be tagged: restic reported no new snapshot", result.code);
}

/** Backs up the output of a command (this app's pg_dump), as one file; no snapshot when the command fails. */
export async function backupCommandOutput(
  repository: Repository,
  options: {
    tag: string;
    filename: string;
    command: string[];
    env?: Record<string, string>;
    signal?: AbortSignal;
  },
): Promise<BackupResult> {
  const reader = backupReader();
  const result = await runRestic(
    repository,
    [
      ...backupArgs(options.tag),
      "--stdin-filename",
      options.filename,
      "--stdin-from-command",
      "--",
      ...options.command,
    ],
    { signal: options.signal, onLine: reader.onLine, collect: false, env: options.env },
  );
  return reader.result(result.code, result.stderr);
}

/**
 * A backup of a stream that arrives in parts (an agent's upload): `write`
 * waits until restic took each part; `finish` ends the input and waits for
 * the snapshot; `abort` stops restic before the end, so no snapshot of an
 * incomplete stream is written.
 */
export type StreamBackup = {
  write(chunk: Buffer): Promise<void>;
  finish(): Promise<BackupResult>;
  abort(): void;
  /** Also observed by the upload session, even while the agent is preparing its first part. */
  result: Promise<BackupResult>;
  ended: Promise<void>;
};

export const REPOSITORY_LOCKED = "The backup repository is locked. Check for an active restic operation.";

/** Do not include stderr, item names or lock owner information in run history or alerts. */
export function resticFailure(code: number | null): string {
  switch (code) {
    case EXIT.locked:
      return REPOSITORY_LOCKED;
    case EXIT.wrongPassword:
      return "The repository password was rejected";
    case EXIT.noRepository:
      return "The backup repository was not found";
    case 126:
    case 127:
      return "restic could not start";
    case EXIT.interrupted:
      return "The backup was stopped";
    case null:
      return "restic stopped unexpectedly";
    default:
      return `The backup failed: restic exited with ${code}`;
  }
}

/** If web crashes, closing its pipe alone looks like a valid EOF to restic.
 * In the Linux image, tie the child to its parent before it can read a byte.
 * Check the parent again after arming the signal to cover a crash during exec.
 * All arguments are positional, never interpolated into the command. */
function spawnStream(repository: Repository, args: string[]) {
  if (process.platform !== "linux") return spawnRestic(repository, args);
  return spawn(
    "setpriv",
    [
      "--pdeathsig",
      "KILL",
      "--",
      "sh",
      "-c",
      'test "$PPID" = "$1" || exit 130; shift; exec "$@"',
      "sh",
      String(process.pid),
      config().RESTIC_BINARY,
      ...args,
    ],
    { env: resticEnv(repository), stdio: ["pipe", "pipe", "pipe"] },
  );
}

export async function startStreamBackup(
  repository: Repository,
  options: { tag: string; filename: string },
): Promise<StreamBackup> {
  await mkdir(cacheDir(), { recursive: true });
  const reader = backupReader();
  const child = spawnStream(repository, [
    ...backupArgs(options.tag, "10s"),
    "--stdin",
    "--stdin-filename",
    options.filename,
  ]);
  let finishing = false;
  let stopped = false;
  let broken = false;
  let closed = false;
  let reap: NodeJS.Timeout | undefined;
  let wakeWriter: (() => void) | undefined;

  function abort() {
    if (stopped || closed) return;
    stopped = true;
    // EOF commits a snapshot. Interrupt first, even when a write is blocked.
    child.once("exit", () => child.stdin.destroy());
    stop(child, 2_000);
  }

  function pipeFailed() {
    if (broken || closed) return;
    broken = true;
    // EPIPE often arrives before exit 11. Give the child time to report its
    // real status, then interrupt it and escalate to SIGKILL if necessary.
    reap = setTimeout(abort, 2_000);
    reap.unref();
    wakeWriter?.();
  }
  child.stdin.on("error", pipeFailed);
  child.stdin.on("close", () => {
    if (!finishing && !stopped) pipeFailed();
  });

  const result = collectOutput(child, { onLine: reader.onLine, collect: false }).then(
    ({ code }) => {
      if (code === EXIT.incomplete) {
        throw new ResticError(
          "restic reported an incomplete archive. Check snapshots before retrying.",
          code,
        );
      }
      if (reader.hasSnapshot() && code !== EXIT.ok) {
        throw new ResticError("An unexpected snapshot was reported. Check snapshots before retrying.", null);
      }
      if (broken && (code === null || code === EXIT.interrupted || code === EXIT.ok)) {
        throw new ResticError("The connection to restic broke during the upload", code);
      }
      if (code !== EXIT.ok) throw new ResticError(resticFailure(code), code);
      if (!finishing || !reader.hasSnapshot())
        throw new ResticError("restic did not confirm the snapshot", code);
      return reader.result(code, "");
    },
    () => {
      throw new ResticError("restic could not start", null);
    },
  );
  function ended() {
    closed = true;
    clearTimeout(reap);
    wakeWriter?.();
  }
  const done = result.then(ended, ended);
  return {
    result,
    ended: done,
    async write(chunk) {
      if (finishing) throw new ResticError("The upload has already ended", null);
      if (!broken && !closed && !stopped && child.exitCode === null) {
        // Only one outstanding part. Its callback waits for the entire write,
        // including backpressure. Close/error also wake it without leaking
        // a listener or a promise reaction per part on a long stream.
        await new Promise<void>((resolve) => {
          wakeWriter = resolve;
          try {
            child.stdin.write(chunk, (error) => {
              if (error) pipeFailed();
              resolve();
            });
          } catch {
            pipeFailed();
          }
        });
        wakeWriter = undefined;
      }
      if (broken || closed || stopped || child.exitCode !== null) await result;
    },
    finish() {
      if (!finishing && !stopped && !closed && !broken) {
        finishing = true;
        try {
          child.stdin.end();
        } catch {
          pipeFailed();
        }
      }
      return result;
    },
    abort,
  };
}

/** A snapshot as `restic snapshots --json` lists it. */
export type SnapshotInfo = {
  id: string;
  shortId: string;
  time: string;
  paths: string[];
  tags: string[];
  bytes: number | null;
  files: number | null;
};

/** The snapshots with the tag (any of the tags), newest first; all without one. */
export async function listSnapshots(
  repository: Repository,
  tag?: string | string[],
  signal?: AbortSignal,
): Promise<SnapshotInfo[]> {
  const tags = tag === undefined ? [] : Array.isArray(tag) ? tag : [tag];
  const args = ["snapshots", "--json", "--no-lock", ...tags.flatMap((item) => ["--tag", item])];
  const timeout = AbortSignal.timeout(300_000);
  const result = await runOrThrow(repository, args, "The snapshots could not be listed", {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const raw = JSON.parse(result.stdout || "[]") as {
    id: string;
    short_id?: string;
    time: string;
    paths?: string[];
    tags?: string[];
    summary?: Summary;
  }[];
  return raw
    .map((item) => ({
      id: item.id,
      shortId: item.short_id ?? item.id.slice(0, 8),
      time: new Date(item.time).toISOString(),
      paths: item.paths ?? [],
      tags: item.tags ?? [],
      bytes: item.summary?.total_bytes_processed ?? null,
      files: item.summary?.total_files_processed ?? null,
    }))
    .sort((a, b) => (a.time < b.time ? 1 : -1));
}

/**
 * Streams a file or a folder of a snapshot: `restic dump`. A folder comes
 * as a tar or zip archive with its content at the root.
 */
export function dumpSnapshot(
  repository: Repository,
  options: { snapshotId: string; path: string; archive?: "tar" | "zip"; signal?: AbortSignal },
): { stream: Readable; done: Promise<void> } {
  const args = options.archive
    ? ["dump", "--archive", options.archive, `${options.snapshotId}:${options.path}`, "/"]
    : ["dump", options.snapshotId, options.path];
  const child = spawnRestic(repository, args);
  child.stdin.end();
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-10_000);
  });
  options.signal?.addEventListener("abort", () => stop(child), { once: true });
  const done = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else
        reject(
          new ResticError(`The download failed: ${errorLine(stderr, `restic exited with ${code}`)}`, code),
        );
    });
  });
  done.catch((error: unknown) => logger.warn({ err: error }, "restic dump failed"));
  return { stream: child.stdout, done };
}

/**
 * The snapshots a retention no longer keeps (`restic forget --dry-run`), for
 * all these tags at once: restic applies the policy to each tag by itself
 * (`--group-by tags`), and the newest snapshot of each always stays.
 */
export async function expiredSnapshots(
  repository: Repository,
  options: { tags: string[]; retention: Retention; signal?: AbortSignal },
): Promise<{ id: string; tags: string[] }[]> {
  const { retention } = options;
  // Without a tag, restic would take every snapshot of the repository.
  if (options.tags.length === 0) return [];
  const result = await runOrThrow(
    repository,
    [
      "forget",
      "--dry-run",
      "--no-lock",
      "--json",
      ...options.tags.flatMap((tag) => ["--tag", tag]),
      "--group-by",
      "tags",
      "--keep-last",
      String(Math.max(1, retention.last)),
      "--keep-hourly",
      String(retention.hourly),
      "--keep-daily",
      String(retention.daily),
      "--keep-weekly",
      String(retention.weekly),
      "--keep-monthly",
      String(retention.monthly),
      "--keep-yearly",
      String(retention.yearly),
    ],
    "Old snapshots could not be removed",
    { signal: options.signal },
  );
  const groups = JSON.parse(result.stdout.trim() || "[]") as {
    remove?: { id: string; tags?: string[] }[] | null;
  }[];
  return groups.flatMap((group) => (group.remove ?? []).map(({ id, tags }) => ({ id, tags: tags ?? [] })));
}

/** Snapshots one restic process forgets. */
export const FORGET_BATCH = 100;

/** Forgets the given snapshots (a deleted source's); the next prune removes their data. */
export async function forgetSnapshots(repository: Repository, ids: string[], signal?: AbortSignal) {
  for (let index = 0; index < ids.length; index += FORGET_BATCH) {
    await runOrThrow(
      repository,
      ["forget", "--retry-lock", "30m", ...ids.slice(index, index + FORGET_BATCH)],
      "The snapshots could not be removed",
      { signal },
    );
  }
}

/** Removes data no snapshot uses any more. */
export async function prune(repository: Repository, signal?: AbortSignal) {
  await runOrThrow(repository, ["prune", "--max-unused", "10%", "--retry-lock", "2h"], "Prune failed", {
    signal,
  });
}

/**
 * Removes stale locks (`restic unlock`): locks that no running restic holds.
 * restic renews its locks every 5 minutes, so a lock older than 30 minutes,
 * or one of this host whose process ended, is stale; live locks stay. A
 * stale lock never goes away by itself: every command that needs the
 * repository to itself (tag, forget, prune) would wait for it and fail.
 * Returns how many locks it removed.
 */
export async function removeStaleLocks(repository: Repository, signal?: AbortSignal): Promise<number> {
  const timeout = AbortSignal.timeout(120_000);
  const result = await runOrThrow(repository, ["unlock"], "Stale locks could not be removed", {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  return Number(/successfully removed (\d+) lock/.exec(result.stdout)?.[1] ?? 0);
}

/** The pack files that `restic check` reports as listed in the index but missing from the bucket. */
export function parseMissingPacks(output: string): string[] {
  return [...new Set([...output.matchAll(/pack ([0-9a-f]{64}): does not exist/g)].map((match) => match[1]!))];
}

/**
 * Checks the repository's structure, and with `readData` (e.g. "5%") reads and verifies that share of the data.
 * `missingPacks`: the pack files the index lists but the bucket does not have.
 */
export async function checkRepository(
  repository: Repository,
  options: { readData?: string; signal?: AbortSignal } = {},
): Promise<{ ok: boolean; message: string | null; missingPacks: string[] }> {
  const args = [
    "check",
    "--retry-lock",
    "2h",
    ...(options.readData ? [`--read-data-subset=${options.readData}`] : []),
  ];
  // Collected line by line: restic reports missing packs first, and later errors can push them out of `stderr`.
  const missingPacks = new Set<string>();
  const collect = (line: string) => parseMissingPacks(line).forEach((id) => missingPacks.add(id));
  const result = await runRestic(repository, args, {
    signal: options.signal,
    onLine: collect,
    onErrorLine: collect,
  });
  if (result.code === 0) return { ok: true, message: null, missingPacks: [] };
  return {
    ok: false,
    message: errorLine(result.stderr, `restic check exited with ${result.code}`),
    missingPacks: [...missingPacks],
  };
}

/** The repository's size in the bucket (after deduplication and compression) and its snapshot count. */
export async function repositoryStats(
  repository: Repository,
  signal?: AbortSignal,
): Promise<{ storedBytes: number | null; snapshots: number | null }> {
  const result = await runOrThrow(
    repository,
    ["stats", "--mode", "raw-data", "--json", "--no-lock"],
    "Stats failed",
    {
      signal,
    },
  );
  const stats = JSON.parse(result.stdout) as { total_size?: number; snapshots_count?: number };
  return { storedBytes: stats.total_size ?? null, snapshots: stats.snapshots_count ?? null };
}
