import { createHash, type Hash } from "node:crypto";
import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import {
  AGENT_STOPPED_MESSAGE,
  type AgentComplete,
  type AgentPoll,
  type AgentPollAnswer,
} from "@backup/shared/api/agent";
import { config } from "../config";
import { getDb, type Db } from "../db/client";
import { runs, sources } from "../db/schema";
import { logger } from "../logger";
import { AppError } from "../http/errors";
import { sourceTag, startStreamBackup, type StreamBackup } from "../restic/restic";
import { openRepository } from "../target/target";
import {
  anyRunning,
  appendLog,
  endInterruptedRuns,
  finishRun,
  isCancelRequested,
  lockClaims,
  type Interruption,
} from "../runs/service";
import type { SourceRow } from "./service";

/*
 * The server side of the backup-agent protocol (meldgrove/backup-agent README,
 * "Protocol"). The web process keeps one upload session per running app
 * backup: a restic process that reads the agent's stream from its input.
 * Parts arrive in order; restic's input closes only after `complete`
 * matched the totals, so an interrupted stream never becomes a snapshot.
 * Run a single web process: sessions live in its memory. A restart of the
 * web process or of the agent ends the upload; the backup is then queued
 * again (endInterruptedRuns), and the agent picks it up at its next poll.
 */

/** No part or progress report for this long after pickup or the last part ends the upload. */
const INACTIVITY_MS = 60 * 60_000;
/** When the web process stops, uploads that completed get this long to save their snapshot. */
const SAVE_GRACE_MS = 20_000;

/** The file name of the stream in every snapshot of an app source. */
export const STREAM_FILENAME = "backup.tar";

type Session = {
  runId: string;
  sourceId: string;
  sourceName: string;
  backup: StreamBackup;
  nextPart: number;
  lastPartSha: string | null;
  total: Hash;
  bytes: number;
  timer: NodeJS.Timeout;
  /** `complete` arrived: restic finishes the snapshot. */
  finishing: boolean;
  /** Parts are handled one after another, also when a retry arrives while the first try is written. */
  queue: Promise<unknown>;
  /** After `complete`: restic writes the snapshot; settles when the run has ended. */
  saving: Promise<void> | null;
  /** A restart ended the upload (interruptSession), which also ends its run or queues it again. */
  interrupted: boolean;
  /**
   * When this attempt was claimed (`Date.now()`, as the run's `startedAt`). A retry keeps the
   * run's ID, so a request that arrived before it (a late `/fail` or part of the earlier
   * attempt) must not touch it.
   */
  startedAt: number;
};

const sessions = new Map<string, Session>();
/** The web process stops: no new uploads start. */
let stopping = false;
/** Totals of uploads that completed lately, so that a repeated `complete` (lost answer) gets 202 again. */
const completed = new Map<string, { sourceId: string; sha256: string }>();

export const jobEnded = (message = "The job ended on the server") => new AppError(410, "job_ended", message);

export function partBytes() {
  return config().AGENT_PART_MB * 1024 * 1024;
}

function endSession(session: Session) {
  clearTimeout(session.timer);
  sessions.delete(session.runId);
}

/** Stops an upload's restic process before the end of its input: no snapshot. */
async function stopSession(session: Session) {
  endSession(session);
  session.backup.abort();
  await session.backup.ended.catch(() => undefined);
}

/** Stops an upload and ends its run (failed or cancelled) with `message`. */
async function abortSession(session: Session, status: "failed" | "cancelled", message: string) {
  // A restart interrupted it (interruptSession ends the run and may queue it again): a part
  // whose write the stop cut short must not fail the run.
  if (session.interrupted) return;
  await stopSession(session);
  await finishRun(getDb(), session.runId, { status, error: message });
  logger.info({ runId: session.runId, sourceId: session.sourceId, status }, "agent upload ended");
}

/** Stops an upload that a restart interrupted; its run is queued again as `interruption` says. */
async function interruptSession(session: Session, message: string, interruption: Interruption) {
  session.interrupted = true;
  await stopSession(session);
  const requeued = await endInterruptedRuns(getDb(), eq(runs.id, session.runId), message, interruption);
  logger.info(
    { runId: session.runId, sourceId: session.sourceId, code: requeued.length > 0 ? "requeued" : "ended" },
    "agent upload interrupted",
  );
}

function armTimer(session: Session) {
  clearTimeout(session.timer);
  session.timer = setTimeout(() => {
    void abortSession(session, "failed", "The agent stopped sending: no part for 60 minutes").catch(
      (error: unknown) => logger.error({ err: error, runId: session.runId }, "could not end an idle upload"),
    );
  }, INACTIVITY_MS);
  session.timer.unref();
}

async function recordProgress(db: Db, session: Session) {
  await db
    .update(runs)
    .set({
      upload: { parts: session.nextPart, bytes: session.bytes, lastActivityAt: new Date().toISOString() },
    })
    .where(eq(runs.id, session.runId));
}

/** Claims the oldest queued backup of the source; null when there is none or the upkeep runs. */
async function claimJob(db: Db, sourceId: string) {
  return db.transaction(async (tx) => {
    await lockClaims(tx);
    if (await anyRunning(tx, ["maintenance"])) return null;
    const [run] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.sourceId, sourceId), eq(runs.kind, "backup"), eq(runs.status, "queued")))
      .orderBy(asc(runs.queuedAt))
      .limit(1)
      .for("update", { skipLocked: true });
    if (!run) return null;
    // This process's clock, as the requests' arrival times: a late request of an earlier
    // attempt is told apart by it (failJob), also before the session exists.
    const startedAt = new Date();
    await tx
      .update(runs)
      .set({
        status: "running",
        startedAt,
        upload: { parts: 0, bytes: 0, lastActivityAt: new Date().toISOString() },
      })
      .where(eq(runs.id, run.id));
    return { runId: run.id, startedAt: startedAt.getTime() };
  });
}

/** `POST /poll`: records the agent's report and hands out the source's next job. */
export async function poll(db: Db, source: SourceRow, report: AgentPoll): Promise<AgentPollAnswer> {
  await db
    .update(sources)
    .set({
      agentLastSeenAt: sql`now()`,
      agentInfo: {
        version: report.agent.version,
        appName: report.app.name,
        appImage: report.app.image,
        database: report.database,
        volumes: [...report.volumes].sort(),
        secrets: [...new Set(report.app.secrets)].sort(),
      },
    })
    .where(eq(sources.id, source.id));
  const answer: AgentPollAnswer = {
    source: { id: source.id, name: source.name },
    pollSeconds: config().AGENT_POLL_SECONDS,
    job: null,
  };
  // `backup-agent check` asks without taking a job; a stopping web process starts none.
  if (report.check || stopping) return answer;
  // An agent polls only when it is idle: an open upload of its source was abandoned (the
  // agent restarted without reporting a stop, as after a crash). A scheduled backup is queued
  // again, once, and this poll hands it out.
  for (const session of [...sessions.values()]) {
    if (session.sourceId === source.id && !session.finishing) {
      await interruptSession(session, "The agent restarted during the upload", "lost");
    }
  }
  const claimed = await claimJob(db, source.id);
  if (!claimed) return answer;
  const { runId } = claimed;
  try {
    const repository = await openRepository(db);
    const backup = await startStreamBackup(repository, {
      tag: sourceTag(source.id),
      filename: STREAM_FILENAME,
    });
    const session: Session = {
      runId,
      sourceId: source.id,
      sourceName: source.name,
      backup,
      nextPart: 0,
      lastPartSha: null,
      total: createHash("sha256"),
      bytes: 0,
      timer: setTimeout(() => undefined, 0),
      finishing: false,
      queue: Promise.resolve(),
      saving: null,
      interrupted: false,
      startedAt: claimed.startedAt,
    };
    sessions.set(runId, session);
    armTimer(session);
    await appendLog(db, runId, `The agent ${report.agent.version} picked up the job`);
    logger.info({ runId, sourceId: source.id }, "agent upload started");
    return { ...answer, job: { id: runId, partBytes: partBytes() } };
  } catch (error) {
    const message = error instanceof AppError ? error.message : "The backup could not start";
    logger.warn({ err: error, runId }, "agent upload could not start");
    await finishRun(db, runId, { status: "failed", error: message });
    return answer;
  }
}

/** The open upload of `runId`; `receivedAt`: when the request arrived (`Date.now()`). */
function sessionOf(runId: string, source: SourceRow, receivedAt: number): Session {
  const session = sessions.get(runId);
  if (!session || session.sourceId !== source.id || session.finishing) throw jobEnded();
  // The request belongs to an earlier attempt of this run (it arrived before this one started).
  if (receivedAt < session.startedAt) throw jobEnded();
  return session;
}

/** `PUT /jobs/:id/parts/:n` */
export async function receivePart(
  db: Db,
  source: SourceRow,
  runId: string,
  part: number,
  sha256: string | undefined,
  body: Buffer,
  receivedAt: number,
): Promise<void> {
  const session = sessionOf(runId, source, receivedAt);
  const digest = createHash("sha256").update(body).digest("hex");
  if (!sha256 || sha256.toLowerCase() !== digest) {
    throw new AppError(422, "checksum_mismatch", "The part arrived damaged; send it again");
  }
  if (body.length > partBytes()) throw new AppError(413, "payload_too_large", "The part is too large");
  const handled = session.queue.then(() => storePart(db, session, part, digest, body));
  session.queue = handled.catch(() => undefined);
  await handled;
}

async function storePart(db: Db, session: Session, part: number, digest: string, body: Buffer) {
  if (!sessions.has(session.runId) || session.finishing) throw jobEnded();
  // The last part again (the agent retried after a timeout): stored already.
  if (part === session.nextPart - 1 && session.lastPartSha === digest) return;
  if (part !== session.nextPart) {
    throw new AppError(409, "out_of_order", `Expected part ${session.nextPart}`, undefined, {
      expected: session.nextPart,
    });
  }
  if (await isCancelRequested(db, session.runId)) {
    await abortSession(session, "cancelled", "Cancelled by an admin");
    throw jobEnded("The job was cancelled");
  }
  try {
    await session.backup.write(body);
  } catch (error) {
    await abortSession(session, "failed", error instanceof Error ? error.message : "restic stopped");
    throw jobEnded("The backup failed on the server");
  }
  session.total.update(body);
  session.bytes += body.length;
  session.nextPart += 1;
  session.lastPartSha = digest;
  armTimer(session);
  await recordProgress(db, session);
}

/** `POST /jobs/:id/complete`: answers at once; restic finishes the snapshot in the background. */
export async function completeJob(
  db: Db,
  source: SourceRow,
  runId: string,
  totals: AgentComplete,
  receivedAt: number,
) {
  const done = completed.get(runId);
  if (done && done.sourceId === source.id && done.sha256 === totals.sha256) return;
  const session = sessionOf(runId, source, receivedAt);
  await session.queue;
  if (!sessions.has(runId) || session.finishing) throw jobEnded();
  const digest = session.total.copy().digest("hex");
  if (totals.parts !== session.nextPart || totals.bytes !== session.bytes || totals.sha256 !== digest) {
    await abortSession(session, "failed", "The stream arrived incomplete (its totals do not match)");
    throw new AppError(422, "stream_mismatch", "The totals do not match what arrived");
  }
  session.finishing = true;
  clearTimeout(session.timer);
  completed.set(runId, { sourceId: source.id, sha256: digest });
  setTimeout(() => completed.delete(runId), 30 * 60_000).unref();
  session.saving = (async () => {
    try {
      const result = await session.backup.finish();
      const warnings = [
        ...totals.warnings,
        ...(result.incomplete ? ["restic could not read everything"] : []),
      ];
      await finishRun(db, runId, {
        status: warnings.length > 0 ? "warning" : "succeeded",
        snapshotId: result.snapshotId,
        stats: result.stats,
        warnings,
      });
      await appendLog(
        db,
        runId,
        `Snapshot ${result.snapshotId.slice(0, 8)} saved (${session.bytes} bytes received)`,
      );
      logger.info({ runId, sourceId: source.id }, "agent upload saved");
    } catch (error) {
      // The web process stopped while restic saved: interruptSession ends the run.
      if (session.interrupted) return;
      logger.warn({ err: error, runId }, "agent upload could not be saved");
      await finishRun(db, runId, {
        status: "failed",
        error: error instanceof Error ? error.message : "The snapshot could not be saved",
      });
    } finally {
      endSession(session);
    }
  })().catch((error: unknown) => logger.error({ err: error, runId }, "could not end an agent upload"));
}

/** `POST /jobs/:id/progress`: the agent works on its stream (pg_dump) before the first part. */
export async function recordJobProgress(db: Db, source: SourceRow, runId: string, receivedAt: number) {
  const session = sessionOf(runId, source, receivedAt);
  if (await isCancelRequested(db, runId)) {
    await abortSession(session, "cancelled", "Cancelled by an admin");
    throw jobEnded("The job was cancelled");
  }
  armTimer(session);
  await recordProgress(db, session);
}

/** `POST /jobs/:id/fail`: the agent could not produce its stream. */
export async function failJob(db: Db, source: SourceRow, runId: string, message: string, receivedAt: number) {
  // `complete` was accepted (the answer may have been lost): the snapshot is being saved.
  if (completed.get(runId)?.sourceId === source.id) return;
  const session = sessions.get(runId);
  // A late `/fail` of an earlier attempt (it arrived before the retry started): the retry goes on.
  if (session && receivedAt < session.startedAt) return;
  // The agent was stopped, as for an update of the agent: a restart, not a failure of the backup.
  // The backup is queued again, whatever its trigger.
  const stopped = message.trim() === AGENT_STOPPED_MESSAGE;
  const text = stopped
    ? "The agent stopped during the upload"
    : `The agent reported: ${message.trim() || "an unknown error"}`;
  if (session && session.sourceId === source.id) {
    if (session.finishing) return;
    if (stopped) await interruptSession(session, text, "stopped");
    else await abortSession(session, "failed", text);
    return;
  }
  // No session (e.g. after a restart of this app): end the run if it still counts as running,
  // unless it was claimed again after this request arrived (a retry still starting up).
  const ofThisJob = and(
    eq(runs.id, runId),
    eq(runs.sourceId, source.id),
    lte(runs.startedAt, new Date(receivedAt)),
  )!;
  if (stopped) {
    await endInterruptedRuns(db, ofThisJob, text, "stopped");
    return;
  }
  await db
    .update(runs)
    .set({ status: "failed", finishedAt: sql`now()`, error: text.slice(0, 1000) })
    .where(and(ofThisJob, eq(runs.status, "running")));
}

/**
 * Uploads that were running when this process started have no session any
 * more (the process before it ended without stopping them, as after a
 * crash): a scheduled backup is queued again, once.
 */
export async function failOrphanedUploads(db: Db) {
  const appSources = db.select({ id: sources.id }).from(sources).where(eq(sources.kind, "app"));
  const requeued = await endInterruptedRuns(
    db,
    and(eq(runs.kind, "backup"), inArray(runs.sourceId, appSources))!,
    "The web process restarted during the upload",
    "lost",
  );
  if (requeued.length > 0) logger.warn({ count: requeued.length }, "uploads queued again after a restart");
}

/**
 * Ends every open upload when the web process stops (a deploy): uploads that
 * completed get a little time to save their snapshot; the others stop, and
 * their backups are queued again, whatever their trigger, for the next web
 * process.
 */
export async function abortAllUploads(reason = "The web process stopped during the upload") {
  stopping = true;
  const saving = [...sessions.values()].flatMap((session) => (session.saving ? [session.saving] : []));
  if (saving.length > 0) {
    let timer: NodeJS.Timeout | undefined;
    const grace = new Promise<void>((resolve) => (timer = setTimeout(resolve, SAVE_GRACE_MS)));
    await Promise.race([Promise.allSettled(saving), grace]);
    clearTimeout(timer);
  }
  await Promise.allSettled(
    [...sessions.values()].map((session) => interruptSession(session, reason, "stopped")),
  );
}

/** Checks open uploads for cancellations by admins (every few seconds, from the web process). */
export async function sweepCancelledUploads(db: Db) {
  for (const session of [...sessions.values()]) {
    if (session.finishing) continue;
    if (await isCancelRequested(db, session.runId)) {
      await abortSession(session, "cancelled", "Cancelled by an admin");
    }
  }
}

/** Tests only. */
export function openUploadCount() {
  return sessions.size;
}

/** Tests only: the web process runs again after abortAllUploads. */
export function resetStoppingForTests() {
  stopping = false;
}
