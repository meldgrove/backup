import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { runs, sources } from "../db/schema";
import { AppError } from "../http/errors";
import type { Repository } from "../restic/restic";
import { clearStaleLocks } from "../restic/locks";
import { pickupDeadline } from "../runs/agent-policy";
import { anyRunning, appendLog, lockClaims } from "../runs/service";
import { openRepository } from "../target/target";
import type { SourceRow } from "./service";

const POLL_WAIT_MS = 35_000;
type Preparation = { url: string; done: Promise<string>; expiry?: NodeJS.Timeout };
const preparations = new Map<string, Preparation>();
let shutdown = new AbortController();

function forget(runId: string, preparation: Preparation) {
  clearTimeout(preparation.expiry);
  if (preparations.get(runId) === preparation) preparations.delete(runId);
}

export async function stopPreparations() {
  shutdown.abort();
  const current = [...preparations];
  for (const [id, preparation] of current) forget(id, preparation);
  await Promise.allSettled(current.map(([, preparation]) => preparation.done));
}

export function resetPreparationsForTests() {
  shutdown = new AbortController();
}

/** A slow check outlives the poll, never a claim. Only a subsequent eligible
 * poll can use its result. Cache no credentials or upload session here. */
async function prepare(runId: string, repository: Repository, receivedAt: number) {
  let preparation = preparations.get(runId);
  if (!preparation || preparation.url !== repository.url) {
    if (preparation) forget(runId, preparation);
    preparation = { url: repository.url, done: clearStaleLocks(repository, shutdown.signal) };
    preparations.set(runId, preparation);
  }
  const current = preparation;
  let timer: NodeJS.Timeout | undefined;
  try {
    const outcome = await Promise.race([
      current.done,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), Math.max(0, receivedAt + POLL_WAIT_MS - Date.now()));
      }),
    ]);
    if (outcome === null) {
      current.expiry ??= setTimeout(() => forget(runId, current), 5 * 60_000).unref();
    } else forget(runId, current);
    return outcome;
  } finally {
    clearTimeout(timer);
  }
}

/** Recheck the same run under the claims lock after storage I/O. */
export async function claimJob(db: Db, source: SourceRow, receivedAt: number) {
  const [candidate] = await db
    .select()
    .from(runs)
    .where(
      and(eq(runs.sourceId, source.id), eq(runs.kind, "backup"), inArray(runs.status, ["queued", "running"])),
    )
    .orderBy(asc(runs.queuedAt))
    .limit(1);
  if (!candidate || candidate.status !== "queued" || candidate.cancelRequested) return null;
  if (Date.now() >= pickupDeadline(candidate)) return null;
  if (candidate.lockRetryAt && candidate.lockRetryAt.getTime() > Date.now()) return "deferred";
  if (await anyRunning(db, ["maintenance"])) return candidate.lockRetryAt ? "deferred" : null;
  let repository: Repository;
  try {
    repository = await openRepository(db);
  } catch (error) {
    await db
      .update(runs)
      .set({
        status: "failed",
        finishedAt: sql`now()`,
        error: error instanceof AppError ? error.message : "The backup repository could not be opened",
      })
      .where(and(eq(runs.id, candidate.id), eq(runs.status, "queued")));
    return null;
  }
  if (shutdown.signal.aborted) return null;
  const cleanup = await prepare(candidate.id, repository, receivedAt);
  if (shutdown.signal.aborted) return null;
  if (!cleanup) return "deferred";
  return db.transaction(async (tx) => {
    await lockClaims(tx);
    if (shutdown.signal.aborted || (await anyRunning(tx, ["maintenance"]))) return null;
    const [run] = await tx
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.id, candidate.id),
          eq(runs.status, "queued"),
          eq(runs.cancelRequested, false),
          inArray(
            runs.sourceId,
            tx
              .select({ id: sources.id })
              .from(sources)
              .where(and(eq(sources.id, source.id), eq(sources.agentTokenHash, source.agentTokenHash!))),
          ),
        ),
      )
      .for("update");
    if (!run || Date.now() >= pickupDeadline(run) || run.agentJobId !== candidate.agentJobId) return null;
    const target = await openRepository(tx);
    if (target.url !== repository.url || shutdown.signal.aborted) return null;
    // Leave room for commit and the HTTP response if the database was slow.
    if (Date.now() - receivedAt >= 50_000) return "deferred" as const;
    const startedAt = new Date();
    const jobId = run.agentJobId ? randomUUID() : run.id;
    await tx
      .update(runs)
      .set({
        status: "running",
        startedAt,
        agentJobId: jobId,
        upload: { parts: 0, bytes: 0, lastActivityAt: startedAt.toISOString() },
      })
      .where(eq(runs.id, run.id));
    await appendLog(
      tx,
      run.id,
      cleanup,
      `The agent picked up the job (lock retry ${run.lockRetryAt ? 1 : 0})`,
    );
    return { runId: run.id, jobId, repository: target, startedAt: startedAt.getTime() };
  });
}
