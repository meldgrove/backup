import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { config } from "../config";
import type { Db } from "../db/client";
import { runs, sources } from "../db/schema";
import { logger } from "../logger";
import {
  appendLog,
  anyRunning,
  endInterruptedRuns,
  finishRun,
  isCancelRequested,
  lockClaims,
  type RunOutcome,
} from "../runs/service";
import { backupCommandOutput, removeStaleLocks, SELF_TAG, type Repository } from "../restic/restic";
import { openRepository } from "../target/target";
import { githubOutline } from "../sources/github";
import { gmailOutline } from "../sources/gmail";
import { driveOutline } from "../sources/google-drive";
import { hubspotOutline } from "../sources/hubspot";
import { mailerliteOutline } from "../sources/mailerlite";
import { notionOutline } from "../sources/notion";
import { backupOutline } from "../sources/outline";
import { personioOutline } from "../sources/personio";
import { s3BucketOutline } from "../sources/s3-bucket";
import { getSourceRow } from "../sources/service";
import { tallyOutline } from "../sources/tally";
import { inheritHubSpotCoverage } from "./hubspot";
import { runMaintenance } from "./maintenance";

type RunRow = typeof runs.$inferSelect;

/** Kinds of source the worker backs up itself (app sources are backed up by their agent). */
const LOCAL_KINDS = [
  "google_drive",
  "personio",
  "s3_bucket",
  "github",
  "hubspot",
  "mailerlite",
  "gmail",
  "notion",
  "tally",
];

/**
 * Claims the oldest queued local backup, this app's own backup, or the upkeep. The upkeep
 * waits while any backup runs (it needs the repository to itself).
 */
export async function claimNextRun(db: Db): Promise<RunRow | null> {
  return db.transaction(async (tx) => {
    await lockClaims(tx);
    const backupsRunning = await anyRunning(tx, ["backup", "self"]);
    const localSources = tx
      .select({ id: sources.id })
      .from(sources)
      .where(inArray(sources.kind, LOCAL_KINDS));
    const [run] = await tx
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.status, "queued"),
          sql`(
            (${runs.kind} = 'backup' and ${runs.sourceId} in ${localSources})
            or ${runs.kind} = 'self'
            ${backupsRunning ? sql`` : sql`or ${runs.kind} = 'maintenance'`}
          )`,
        ),
      )
      .orderBy(asc(runs.queuedAt))
      .limit(1)
      .for("update", { skipLocked: true });
    if (!run) return null;
    const [started] = await tx
      .update(runs)
      .set({ status: "running", startedAt: sql`now()` })
      .where(eq(runs.id, run.id))
      .returning();
    return started ?? null;
  });
}

/**
 * Runs that count as running although the worker executes none have lost
 * their process. Run a single worker.
 *
 * - `restart`: when the worker starts, the process before it ended during
 *   them without stopping them (a crash, a kill): a scheduled run is queued
 *   again, once; others fail (endInterruptedRuns, `lost`). A worker that
 *   stops (a deploy) queues its run again itself (executeRun).
 * - `lost_end`: before each claim, a run whose end the database did not
 *   take fails; it would otherwise run forever and hold back the upkeep and
 *   its source's next backups.
 */
export async function failInterruptedRuns(db: Db, cause: "restart" | "lost_end") {
  const localSources = db.select({ id: sources.id }).from(sources).where(inArray(sources.kind, LOCAL_KINDS));
  const workerRuns = sql`(${runs.kind} in ('self', 'maintenance') or (${runs.kind} = 'backup' and ${runs.sourceId} in ${localSources}))`;
  if (cause === "restart") {
    const requeued = await endInterruptedRuns(db, workerRuns, "The worker restarted during the run", "lost");
    if (requeued.length > 0) logger.warn({ count: requeued.length }, "runs queued again after a restart");
    return;
  }
  const interrupted = await db
    .update(runs)
    .set({
      status: "failed",
      finishedAt: sql`now()`,
      error: "The run ended, but its result could not be saved",
    })
    .where(and(eq(runs.status, "running"), workerRuns))
    .returning({ id: runs.id });
  if (interrupted.length > 0) logger.warn({ count: interrupted.length }, "runs without a process ended");
}

/** libpq's settings from a database URL, so that the password never appears in pg_dump's arguments. */
export function pgEnv(databaseUrl: string): Record<string, string> {
  const url = new URL(databaseUrl);
  const env: Record<string, string> = {
    PGHOST: decodeURIComponent(url.hostname),
    PGPORT: url.port || "5432",
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.replace(/^\//, "")),
  };
  const sslmode = url.searchParams.get("sslmode");
  if (sslmode) env.PGSSLMODE = sslmode;
  return env;
}

async function backupSource(
  db: Db,
  run: RunRow,
  repository: Repository,
  signal: AbortSignal,
): Promise<RunOutcome> {
  const source = await getSourceRow(db, run.sourceId!);
  const log = (line: string) => appendLog(db, run.id, line);
  const outline =
    source.kind === "google_drive"
      ? driveOutline(source, { signal, log })
      : source.kind === "s3_bucket"
        ? s3BucketOutline(source, { signal, log })
        : source.kind === "github"
          ? githubOutline(source, { signal, log })
          : source.kind === "hubspot"
            ? hubspotOutline(source, {
                signal,
                log,
                inheritCoverage: (saved) => inheritHubSpotCoverage(db, source.id, repository, signal, saved),
              })
            : source.kind === "mailerlite"
              ? mailerliteOutline(source, { signal, log })
              : source.kind === "gmail"
                ? gmailOutline(source, { signal, log })
                : source.kind === "notion"
                  ? notionOutline(source, { signal, log })
                  : source.kind === "tally"
                    ? tallyOutline(source, { signal, log })
                    : personioOutline(source, { signal, log });
  const result = await backupOutline({ sourceId: source.id, repository, source: outline, signal, log });
  if (result.errors.length > 0) await appendLog(db, run.id, ...result.errors.slice(0, 150));
  await log(`Snapshot ${result.snapshotId.slice(0, 8)} saved`);
  return {
    status: result.warnings.length > 0 ? "warning" : "succeeded",
    snapshotId: result.snapshotId,
    stats: result.stats,
    warnings: result.warnings,
  };
}

async function backupSelf(
  db: Db,
  run: RunRow,
  repository: Repository,
  signal: AbortSignal,
): Promise<RunOutcome> {
  await appendLog(db, run.id, "Dumping this app's database");
  const result = await backupCommandOutput(repository, {
    tag: SELF_TAG,
    // The path is part of the restore contract, including existing recovery kits.
    filename: "backups.dump",
    command: [config().PG_DUMP_BINARY, "--format=custom", "--compress=0"],
    env: pgEnv(config().DATABASE_URL),
    signal,
  });
  await appendLog(db, run.id, `Snapshot ${result.snapshotId.slice(0, 8)} saved`);
  return { status: "succeeded", snapshotId: result.snapshotId, stats: result.stats, warnings: [] };
}

/**
 * Removes the repository's stale locks before a run, so that a lock no
 * restic holds any more never holds back backups and the upkeep. The run
 * goes on when that fails: its own restic commands then report the problem.
 */
async function clearStaleLocks(db: Db, run: RunRow, repository: Repository, signal: AbortSignal) {
  try {
    const removed = await removeStaleLocks(repository, signal);
    if (removed === 0) return;
    await appendLog(db, run.id, `Removed ${removed} stale lock(s) from the repository`);
    logger.warn({ runId: run.id, count: removed }, "stale restic locks removed");
  } catch (error) {
    if (signal.aborted) throw error;
    logger.warn({ err: error, runId: run.id }, "stale restic locks could not be removed");
  }
}

/**
 * Executes a claimed run to its end; an admin's cancellation stops it within
 * seconds. `stop` (the worker stops, as for a deploy) stops it too: restic
 * removes its locks, and the run is queued again, whatever its trigger.
 */
export async function executeRun(db: Db, run: RunRow, stop?: AbortSignal) {
  const controller = new AbortController();
  const signal = stop ? AbortSignal.any([controller.signal, stop]) : controller.signal;
  const watcher = setInterval(() => {
    void isCancelRequested(db, run.id).then(
      (cancel) => cancel && controller.abort(),
      () => undefined,
    );
  }, 5_000);
  watcher.unref();
  let outcome: RunOutcome;
  try {
    const repository = await openRepository(db);
    await clearStaleLocks(db, run, repository, signal);
    if (run.kind === "maintenance") outcome = await runMaintenance(db, run, repository, signal);
    else if (run.kind === "self") outcome = await backupSelf(db, run, repository, signal);
    else outcome = await backupSource(db, run, repository, signal);
  } catch (error) {
    if (stop?.aborted && !controller.signal.aborted) {
      const requeued = await endInterruptedRuns(
        db,
        eq(runs.id, run.id),
        "The worker stopped during the run",
        "stopped",
      );
      logger.info({ runId: run.id, code: requeued.length > 0 ? "requeued" : "ended" }, "run interrupted");
      return;
    }
    const message = error instanceof Error ? error.message : "The run failed";
    outcome = controller.signal.aborted
      ? { status: "cancelled", error: "Cancelled by an admin" }
      : { status: "failed", error: message };
    if (!controller.signal.aborted) logger.warn({ err: error, runId: run.id, code: run.kind }, "run failed");
  } finally {
    clearInterval(watcher);
  }
  await finishRun(db, run.id, outcome);
  logger.info({ runId: run.id, status: outcome.status, code: run.kind }, "run finished");
}

/** One step of the worker: claim and execute the next run, if any; none once `stop` is aborted. */
export async function executeNext(db: Db, stop?: AbortSignal): Promise<boolean> {
  if (stop?.aborted) return false;
  await failInterruptedRuns(db, "lost_end");
  const run = await claimNextRun(db);
  if (!run) return false;
  await executeRun(db, run, stop);
  return !stop?.aborted;
}
