import { createHash, randomInt, type Hash } from "node:crypto";
import { and, eq, inArray, isNull, lte, sql } from "drizzle-orm";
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
import { EXIT, ResticError, sourceTag, startStreamBackup, type StreamBackup } from "../restic/restic";
import { LOCK_EXHAUSTED, LOCK_PENDING, pickupDeadline } from "../runs/agent-policy";
import {
  appendLog,
  endInterruptedRuns,
  finishRun,
  isCancelRequested,
  type Interruption,
  type RunOutcome,
} from "../runs/service";
import { claimJob, resetPreparationsForTests, stopPreparations } from "./agent-claim";
import type { SourceRow } from "./service";

/** One web process owns the streams. Run IDs are stable, protocol job IDs are per attempt. */
const INACTIVITY_MS = 60 * 60_000;
const SAVE_GRACE_MS = 20_000;
export const STREAM_FILENAME = "backup.tar";

type Session = {
  runId: string;
  jobId: string;
  sourceId: string;
  backup: StreamBackup;
  nextPart: number;
  lastPartSha: string | null;
  total: Hash;
  bytes: number;
  timer?: NodeJS.Timeout;
  queue: Promise<unknown>;
  saving?: Promise<void>;
  ending?: Promise<void>;
  startedAt: number;
};

const sessions = new Map<string, Session>();
const polling = new Set<string>();
let stopping = false;
type Receipt = Pick<AgentComplete, "parts" | "bytes" | "sha256"> & { sourceId: string };
const completed = new Map<string, Receipt>();

export const jobEnded = (message = "The job ended on the server") => new AppError(410, "job_ended", message);

export function partBytes() {
  return config().AGENT_PART_MB * 1024 * 1024;
}

type End = RunOutcome | { interruption: Interruption; message: string } | { failure: unknown };

function ownsRun(session: Session) {
  return and(eq(runs.id, session.runId), eq(runs.agentJobId, session.jobId), eq(runs.status, "running"))!;
}

/** All terminal paths join the same decision. Reap the child before releasing
 * ownership. A queued retry never shares input, callbacks or receipts. */
function endSession(session: Session, end: End): Promise<void> {
  if (session.ending) return session.ending;
  clearTimeout(session.timer);
  session.ending = settle(session, end).finally(() => {
    sessions.delete(session.jobId);
  });
  return session.ending;
}

async function settle(session: Session, end: End) {
  const { runId, backup } = session;
  backup.abort();
  await backup.ended;
  await getDb().transaction(async (tx) => {
    const [run] = await tx.select().from(runs).where(ownsRun(session)).for("update");
    if (!run) return;
    if ("interruption" in end) {
      await endInterruptedRuns(tx, ownsRun(session), end.message, end.interruption);
      return;
    }
    let outcome: RunOutcome;
    if (run.cancelRequested && !("snapshotId" in end)) {
      outcome = { status: "cancelled", error: "Cancelled by an admin" };
    } else if ("failure" in end) {
      const error = end.failure;
      let message = error instanceof ResticError ? error.message : "The backup stream failed";
      if (error instanceof ResticError && error.exitCode === EXIT.locked) {
        const elapsed = Math.max(0, Date.now() - session.startedAt);
        const retryAt = new Date(Date.now() + randomInt(3_000, 7_001));
        const scheduled = run.trigger === "schedule" || run.trigger === "retry";
        const retry = !run.lockRetryAt && scheduled && retryAt.getTime() < pickupDeadline(run);
        await appendLog(
          tx,
          runId,
          `Repository locked (restic exit 11) after ${elapsed} ms. Lock retries used: ${run.lockRetryAt ? 1 : 0}.`,
          retry
            ? `Queued one fresh upload for ${retryAt.toISOString()} or later.`
            : "No further lock retry. Backup failed.",
        );
        if (retry) {
          await tx
            .update(runs)
            .set({
              status: "queued",
              startedAt: null,
              upload: null,
              lockRetryAt: retryAt,
              error: LOCK_PENDING,
            })
            .where(ownsRun(session));
          return;
        }
        if (run.lockRetryAt) message = LOCK_EXHAUSTED;
      }
      outcome = { status: "failed", error: message };
    } else outcome = end;
    await finishRun(tx, runId, outcome);
    const detail =
      "snapshotId" in outcome && outcome.snapshotId
        ? `Snapshot ${outcome.snapshotId.slice(0, 8)} saved (${session.bytes} bytes received)`
        : "Upload ended";
    await appendLog(
      tx,
      runId,
      `${detail}. Final status: ${outcome.status}. Lock retries used: ${run.lockRetryAt ? 1 : 0}.`,
    );
  });
}

function armTimer(session: Session) {
  clearTimeout(session.timer);
  session.timer = setTimeout(() => {
    void endSession(session, {
      status: "failed",
      error: "The agent stopped sending: no part for 60 minutes",
    }).catch(() => logger.error({ runId: session.runId }, "could not end an idle upload"));
  }, INACTIVITY_MS);
  session.timer.unref();
}

function active(session: Session) {
  if (session.ending || session.saving) throw jobEnded();
}

async function recordProgress(db: Db, session: Session, saving = false) {
  active(session);
  const [updated] = await db
    .update(runs)
    .set({
      upload: {
        parts: session.nextPart,
        bytes: session.bytes,
        lastActivityAt: new Date().toISOString(),
        ...(saving ? { saving: true } : {}),
      },
    })
    .where(and(ownsRun(session), eq(runs.cancelRequested, false)))
    .returning({ id: runs.id });
  if (!updated) {
    await endSession(session, { status: "cancelled", error: "Cancelled by an admin" });
    throw jobEnded("The job was cancelled");
  }
  active(session);
  if (!saving) armTimer(session);
}

/** POST /poll. Overlapping polls from the same agent must not look like a restart. */
export async function poll(
  db: Db,
  source: SourceRow,
  report: AgentPoll,
  receivedAt = Date.now(),
): Promise<AgentPollAnswer> {
  const answer: AgentPollAnswer = {
    source: { id: source.id, name: source.name },
    pollSeconds: config().AGENT_POLL_SECONDS,
    job: null,
  };
  const eligible = !report.check && !stopping && !polling.has(source.id);
  if (eligible) polling.add(source.id);
  try {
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
    if (!eligible || stopping) return answer;
    for (const session of sessions.values()) {
      if (session.sourceId !== source.id) continue;
      if (session.saving || session.ending || receivedAt < session.startedAt) return answer;
      // The protocol polls only when idle. A later poll with an open job
      // means the agent lost the upload without reporting a stop.
      await endSession(session, { interruption: "lost", message: "The agent restarted during the upload" });
    }
    const claimed = await claimJob(db, source, receivedAt);
    if (!claimed) return answer;
    if (claimed === "deferred") return { ...answer, pollSeconds: Math.min(answer.pollSeconds, 10) };
    const { runId, jobId, startedAt } = claimed;
    let backup: StreamBackup;
    try {
      backup = await startStreamBackup(claimed.repository, {
        tag: sourceTag(source.id),
        filename: STREAM_FILENAME,
      });
    } catch {
      await finishRun(db, runId, { status: "failed", error: "The backup could not start" });
      return answer;
    }
    const session: Session = {
      runId,
      jobId,
      startedAt,
      sourceId: source.id,
      backup,
      nextPart: 0,
      lastPartSha: null,
      total: createHash("sha256"),
      bytes: 0,
      queue: Promise.resolve(),
    };
    sessions.set(jobId, session);
    armTimer(session);
    // A child may exit while the agent is still dumping a database.
    void backup.result
      .catch((failure: unknown) => endSession(session, { failure }))
      .catch(() => logger.error({ runId }, "could not end an agent upload"));
    if (stopping) {
      await endSession(session, {
        interruption: "stopped",
        message: "The web process stopped during the upload",
      });
      return answer;
    }
    logger.info({ runId, sourceId: source.id }, "agent upload started");
    return {
      ...answer,
      pollSeconds: Math.min(answer.pollSeconds, 30),
      job: { id: jobId, partBytes: partBytes() },
    };
  } finally {
    if (eligible) polling.delete(source.id);
  }
}

function sessionOf(jobId: string, source: SourceRow, receivedAt: number): Session {
  const session = sessions.get(jobId);
  if (!session || session.sourceId !== source.id || receivedAt < session.startedAt) throw jobEnded();
  return session;
}

/** Serialize part retries, progress and completion. Interrupts can still stop a blocked writer. */
function enqueue(session: Session, work: () => Promise<void>) {
  const handled = session.queue.then(work);
  session.queue = handled.catch(() => undefined);
  return handled;
}

export async function receivePart(
  db: Db,
  source: SourceRow,
  jobId: string,
  part: number,
  sha256: string | undefined,
  body: Buffer,
  receivedAt: number,
): Promise<void> {
  const session = sessionOf(jobId, source, receivedAt);
  active(session);
  const digest = createHash("sha256").update(body).digest("hex");
  if (!sha256 || sha256.toLowerCase() !== digest) {
    throw new AppError(422, "checksum_mismatch", "The part arrived damaged; send it again");
  }
  if (body.length > partBytes()) throw new AppError(413, "payload_too_large", "The part is too large");
  return enqueue(session, () => storePart(db, session, part, digest, body));
}

async function storePart(db: Db, session: Session, part: number, digest: string, body: Buffer) {
  active(session);
  if (part === session.nextPart - 1 && session.lastPartSha === digest) return;
  if (part !== session.nextPart) {
    throw new AppError(409, "out_of_order", `Expected part ${session.nextPart}`, undefined, {
      expected: session.nextPart,
    });
  }
  if (await isCancelRequested(db, session.runId)) {
    await endSession(session, { status: "cancelled", error: "Cancelled by an admin" });
    throw jobEnded("The job was cancelled");
  }
  active(session);
  try {
    await session.backup.write(body);
  } catch (failure) {
    await endSession(session, { failure });
    throw jobEnded("The backup failed on the server");
  }
  active(session);
  session.total.update(body);
  session.bytes += body.length;
  session.nextPart += 1;
  session.lastPartSha = digest;
  await recordProgress(db, session);
}

function acknowledged(jobId: string, sourceId: string, totals: AgentComplete) {
  const done = completed.get(jobId);
  return (
    done &&
    done.sourceId === sourceId &&
    done.sha256 === totals.sha256 &&
    done.parts === totals.parts &&
    done.bytes === totals.bytes
  );
}

/** POST /complete acknowledges receipt of a verified stream, before the save finishes. */
export async function completeJob(
  db: Db,
  source: SourceRow,
  jobId: string,
  totals: AgentComplete,
  receivedAt: number,
) {
  if (acknowledged(jobId, source.id, totals)) return;
  const session = sessionOf(jobId, source, receivedAt);
  return enqueue(session, async () => {
    if (acknowledged(jobId, source.id, totals)) return;
    active(session);
    const digest = session.total.copy().digest("hex");
    // Even an empty app sends a tar manifest. restic can write an incomplete
    // snapshot for empty stdin, so refuse that stream before sending EOF.
    if (
      !session.bytes ||
      totals.parts !== session.nextPart ||
      totals.bytes !== session.bytes ||
      totals.sha256 !== digest
    ) {
      await endSession(session, {
        status: "failed",
        error: "The stream arrived incomplete (its totals do not match)",
      });
      throw new AppError(422, "stream_mismatch", "The totals do not match what arrived");
    }
    // Persist the point of no safe replay before EOF, including across a crash.
    await recordProgress(db, session, true);
    active(session);
    clearTimeout(session.timer);
    completed.set(jobId, { sourceId: source.id, sha256: digest, parts: totals.parts, bytes: totals.bytes });
    setTimeout(() => completed.delete(jobId), 30 * 60_000).unref();
    session.saving = session.backup
      .finish()
      .then(
        (result) => {
          const { warnings } = totals;
          return endSession(session, {
            status: warnings.length > 0 ? "warning" : "succeeded",
            snapshotId: result.snapshotId,
            stats: result.stats,
            warnings,
          });
        },
        (failure: unknown) => endSession(session, { failure }),
      )
      .catch(() => logger.error({ runId: session.runId }, "could not save the upload result"));
  });
}

export async function recordJobProgress(db: Db, source: SourceRow, jobId: string, receivedAt: number) {
  const session = sessionOf(jobId, source, receivedAt);
  return enqueue(session, () => recordProgress(db, session));
}

export async function failJob(db: Db, source: SourceRow, jobId: string, message: string, receivedAt: number) {
  if (completed.get(jobId)?.sourceId === source.id) return;
  const stopped = message.trim() === AGENT_STOPPED_MESSAGE;
  const text = stopped
    ? "The agent stopped during the upload"
    : `The agent reported: ${message.trim() || "an unknown error"}`;
  const session = sessions.get(jobId);
  if (session) {
    if (session.sourceId !== source.id || session.saving || receivedAt < session.startedAt) return;
    return endSession(
      session,
      stopped ? { interruption: "stopped", message: text } : { status: "failed", error: text },
    );
  }
  // Only legacy uploads lacked an attempt ID. Never use an old job ID to
  // finish a newly claimed run, even before its session exists.
  const legacy = and(
    eq(runs.id, jobId),
    eq(runs.sourceId, source.id),
    isNull(runs.agentJobId),
    lte(runs.startedAt, new Date(receivedAt)),
  )!;
  if (stopped) await endInterruptedRuns(db, legacy, text, "stopped");
  else
    await db
      .update(runs)
      .set({ status: "failed", finishedAt: sql`now()`, error: text.slice(0, 1000) })
      .where(and(legacy, eq(runs.status, "running")));
}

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

export async function abortAllUploads(reason = "The web process stopped during the upload") {
  stopping = true;
  const preparing = stopPreparations();
  const saving = [...sessions.values()].flatMap((session) => (session.saving ? [session.saving] : []));
  if (saving.length > 0) {
    let timer: NodeJS.Timeout | undefined;
    const grace = new Promise<void>((resolve) => (timer = setTimeout(resolve, SAVE_GRACE_MS)));
    await Promise.race([Promise.allSettled(saving), grace]);
    clearTimeout(timer);
  }
  await Promise.allSettled([
    preparing,
    ...[...sessions.values()].map((session) =>
      endSession(session, { interruption: "stopped", message: reason }),
    ),
  ]);
}

export async function sweepCancelledUploads(db: Db) {
  for (const session of [...sessions.values()]) {
    if (session.saving || session.ending) continue;
    const cancelled = await isCancelRequested(db, session.runId);
    if (cancelled && !session.saving) {
      await endSession(session, { status: "cancelled", error: "Cancelled by an admin" });
    }
  }
}

export function openUploadCount() {
  return sessions.size;
}

export function resetStoppingForTests() {
  stopping = false;
  resetPreparationsForTests();
}
