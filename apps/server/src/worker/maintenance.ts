import {
  DEFAULT_RETENTION,
  retentionOf,
  type Retention,
  type RetentionInput,
} from "@backup/shared/api/schedule";
import { config } from "../config";
import type { Db, DbOrTx } from "../db/client";
import { sources, type runs } from "../db/schema";
import { readSetting, updateSetting, writeSetting } from "../core/settings";
import { appendLog, type RunOutcome } from "../runs/service";
import {
  checkRepository,
  expiredSnapshots,
  FORGET_BATCH,
  forgetSnapshots,
  listSnapshots,
  prune,
  repositoryStats,
  repositoryUrl,
  SELF_TAG,
  sourceTag,
  type Repository,
} from "../restic/restic";
import { restoreLostPacks } from "../target/objects";
import { openRepositoryBucket, REPOSITORY_KEY, testTarget, type RepositoryHealth } from "../target/target";
import { compareListedSnapshots, noteForgotten, recordListedSnapshots } from "./listed-snapshots";

type RunRow = typeof runs.$inferSelect;

/** Tags of deleted sources whose snapshots the next upkeep forgets, with the repository they are in. */
const FORGET_KEY = "forget_tags";
type ForgetRequest = { tag: string; repository: string };

export async function queueForget(db: DbOrTx, tag: string, repository: string) {
  await updateSetting<ForgetRequest[]>(db, FORGET_KEY, (requests) => [
    ...(requests ?? []).filter((request) => request.tag !== tag || request.repository !== repository),
    { tag, repository },
  ]);
}

/**
 * Forgets the snapshots of deleted sources (`queueForget`) in this
 * repository; a request stays queued until that worked. Requests for another
 * repository (the target moved) stay as they are.
 */
export async function forgetDeletedSources(db: DbOrTx, repository: Repository, signal?: AbortSignal) {
  const problems: string[] = [];
  const requests = (await readSetting<ForgetRequest[]>(db, FORGET_KEY)) ?? [];
  for (const request of requests.filter((item) => item.repository === repository.url)) {
    signal?.throwIfAborted();
    try {
      const ids = (await listSnapshots(repository, request.tag, signal)).map((item) => item.id);
      await noteForgotten(db, repository.url, ids);
      await forgetSnapshots(repository, ids, signal);
      await updateSetting<ForgetRequest[]>(db, FORGET_KEY, (current) =>
        (current ?? []).filter((item) => item.tag !== request.tag || item.repository !== request.repository),
      );
    } catch (error) {
      if (signal?.aborted) throw error;
      problems.push(`Forgetting the snapshots of a deleted source: ${(error as Error).message}`);
    }
  }
  return problems;
}

/**
 * Forgets what each source's retention no longer keeps. Every restic process
 * opens the repository in the bucket anew, so sources with the same
 * retention share them. Snapshots with the tags of two sources wait for a
 * second round, one source after the other: what the second source forgets
 * depends on what the first left. Returns the problems; one failure does not
 * hold back the rest.
 */
export async function applyRetention(
  db: DbOrTx,
  repository: Repository,
  tagged: { tag: string; name: string; retention: RetentionInput }[],
  signal?: AbortSignal,
): Promise<string[]> {
  const problems: string[] = [];
  const known = new Set(tagged.map(({ tag }) => tag));
  const isShared = (snapshot: { tags: string[] }) => snapshot.tags.filter((tag) => known.has(tag)).length > 1;
  let sharedExpired = false;

  /** Forgets the expired snapshots of these sources that are (or are not) shared. */
  const apply = async (tags: string[], names: string[], retention: Retention, shared: boolean) => {
    const attempt = async (step: () => Promise<void>) => {
      signal?.throwIfAborted();
      try {
        await step();
      } catch (error) {
        if (signal?.aborted) throw error;
        problems.push(`Retention of ${names.join(", ")}: ${(error as Error).message}`);
      }
    };
    let ids: string[] = [];
    await attempt(async () => {
      const expired = await expiredSnapshots(repository, { tags, retention, signal });
      sharedExpired ||= expired.some(isShared);
      ids = expired.filter((snapshot) => isShared(snapshot) === shared).map(({ id }) => id);
    });
    for (let index = 0; index < ids.length; index += FORGET_BATCH) {
      const batch = ids.slice(index, index + FORGET_BATCH);
      await attempt(async () => {
        // Noted first: an upkeep cut short in between must not miss them later. Only this batch:
        // prune waits for every snapshot that is not noted.
        await noteForgotten(db, repository.url, batch);
        await forgetSnapshots(repository, batch, signal);
      });
    }
  };

  const policies = new Map<string, { retention: Retention; tags: string[]; names: string[] }>();
  for (const { tag, name, retention: input } of tagged) {
    const retention = retentionOf(input);
    const { last, hourly, daily, weekly, monthly, yearly } = retention;
    const key = [last, hourly, daily, weekly, monthly, yearly].join();
    const policy = policies.get(key) ?? { retention, tags: [], names: [] };
    policy.tags.push(tag);
    policy.names.push(name);
    policies.set(key, policy);
  }
  for (const { retention, tags, names } of policies.values()) await apply(tags, names, retention, false);
  if (sharedExpired) {
    for (const { tag, name, retention } of tagged) await apply([tag], [name], retentionOf(retention), true);
  }
  return problems;
}

/** Prune; its failure as a message. */
async function pruneOrProblem(repository: Repository, signal: AbortSignal): Promise<string | null> {
  try {
    await prune(repository, signal);
    return null;
  } catch (error) {
    if (signal.aborted) throw error;
    return (error as Error).message;
  }
}

/** Share of the data read and verified by the weekly check (Sundays); other days check the structure only. */
export const WEEKLY_READ_DATA = "5%";

function isSunday(now: Date) {
  return new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: config().TZ }).format(now) === "Sun";
}

/**
 * The repository's daily upkeep: each source's retention (and this app's
 * own), prune, an integrity check (on Sundays it also reads a share of the
 * data), the size, and the bucket's protection settings. Prune (and the
 * retention before it) waits while the bucket leaves a known snapshot out
 * of its listing (`listed-snapshots.ts`); pack files the check finds
 * missing are put back from the bucket's earlier versions (`restoreLostPacks`).
 */
export async function runMaintenance(
  db: Db,
  run: RunRow,
  repository: Repository,
  signal: AbortSignal,
): Promise<RunOutcome> {
  const log = (line: string) => appendLog(db, run.id, line);
  const problems: string[] = [];
  const warnings: string[] = [];

  // The bucket as the run started, for putting lost packs back (an admin may move the target meanwhile).
  const bucket = await openRepositoryBucket(db);

  /** Lists the snapshots and compares them with the known ones; `problem` when prune must wait. */
  const compare = async () => {
    const at = new Date();
    try {
      const listed = await listSnapshots(repository, undefined, signal);
      const { problem, warning } = await compareListedSnapshots(db, {
        repositoryUrl: repository.url,
        upkeepRunId: run.id,
        listed,
      });
      if (warning && !warnings.includes(warning)) warnings.push(warning);
      return { problem, listed, at };
    } catch (error) {
      if (signal.aborted) throw error;
      return { problem: `Prune was skipped: ${(error as Error).message}`, listed: null, at };
    }
  };

  let hold: string | null = null;
  let pruneProblem: string | null = null;
  /** Prunes while the listing holds every known snapshot; otherwise `hold` says why not. */
  const guardedPrune = async () => {
    pruneProblem = null;
    const latest = await compare();
    hold = latest.problem;
    if (hold || !latest.listed) return;
    await recordListedSnapshots(db, repository.url, latest.at, latest.listed);
    await log("Removing data no snapshot uses (prune)");
    pruneProblem = await pruneOrProblem(repository, signal);
  };

  await log("Checking that the bucket lists every snapshot");
  hold = (await compare()).problem;
  if (!hold) {
    problems.push(...(await forgetDeletedSources(db, repository, signal)));
    signal.throwIfAborted();

    const all = await db
      .select({ id: sources.id, name: sources.name, retention: sources.retention })
      .from(sources);
    await log(`Applying retention to ${all.length} source(s) and this app's own backups`);
    problems.push(
      ...(await applyRetention(
        db,
        repository,
        [
          ...all.map(({ id, name, retention }) => ({ tag: sourceTag(id), name, retention })),
          { tag: SELF_TAG, name: "this app", retention: DEFAULT_RETENTION },
        ],
        signal,
      )),
    );
    signal.throwIfAborted();

    // Again, right before prune: a snapshot may have dropped out of the listing meanwhile.
    await guardedPrune();
  }
  signal.throwIfAborted();

  const readData = isSunday(new Date()) ? WEEKLY_READ_DATA : null;
  await log(
    readData ? `Checking the repository and reading ${readData} of its data` : "Checking the repository",
  );
  let check = await checkRepository(repository, { readData: readData ?? undefined, signal });
  signal.throwIfAborted();
  if (!check.ok && check.missingPacks.length > 0) {
    await log(
      `${check.missingPacks.length} data file(s) are missing: putting them back from the bucket's earlier versions`,
    );
    try {
      if (repositoryUrl(bucket) !== repository.url) throw new Error("The target changed during the upkeep");
      const { restored, notFound } = await restoreLostPacks(bucket, check.missingPacks, signal);
      if (notFound.length > 0) {
        problems.push(`${notFound.length} missing data file(s) have no earlier version in the bucket`);
      }
      if (restored.length > 0) {
        warnings.push(`Put back ${restored.length} lost data file(s) from the bucket's earlier versions`);
        if (pruneProblem) {
          await log("Pruning again");
          await guardedPrune();
        }
        await log("Checking the repository again");
        check = await checkRepository(repository, { readData: readData ?? undefined, signal });
      }
    } catch (error) {
      if (signal.aborted) throw error;
      problems.push(`Lost data files could not be put back: ${(error as Error).message}`);
    }
    signal.throwIfAborted();
  }
  // After both prunes: the retry after putting packs back may be held too.
  if (hold) problems.push(hold);
  if (pruneProblem) problems.push(pruneProblem);
  if (!check.ok) problems.push(`Integrity check: ${check.message ?? "failed"}`);

  const health: RepositoryHealth = {
    stats: null,
    lastCheck: { at: new Date().toISOString(), ok: check.ok, readData, message: check.message },
  };
  try {
    health.stats = { checkedAt: new Date().toISOString(), ...(await repositoryStats(repository, signal)) };
  } catch (error) {
    warnings.push((error as Error).message);
  }
  signal.throwIfAborted();
  await writeSetting(db, REPOSITORY_KEY, health);

  try {
    await testTarget(db);
  } catch (error) {
    warnings.push(`Bucket settings: ${(error as Error).message}`);
  }

  if (problems.length > 0) {
    await appendLog(db, run.id, ...problems);
    return { status: "failed", error: problems[0]!, warnings: [...problems.slice(1), ...warnings] };
  }
  await log("Upkeep done");
  return { status: warnings.length > 0 ? "warning" : "succeeded", snapshotId: null, stats: null, warnings };
}
