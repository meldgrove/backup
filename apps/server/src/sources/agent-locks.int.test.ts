import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_RETENTION } from "@backup/shared/api/schedule";
import { config } from "../config";
import { getDb } from "../db/client";
import { runs } from "../db/schema";
import * as restic from "../restic/restic";
import * as locks from "../restic/locks";
import {
  AGENT_PICKUP_MS,
  LOCK_EXHAUSTED,
  LOCK_EXPIRED,
  LOCK_PENDING,
  SAVE_UNCERTAIN,
} from "../runs/agent-policy";
import { createRun, finishRun, requestCancel } from "../runs/service";
import * as target from "../target/target";
import { createUser, eventually, locksOf, request, resetDatabase } from "../test/helpers";
import { claimNextRun } from "../worker/execute";
import { expireAgentRuns } from "../worker/scheduler";
import { abortAllUploads, failOrphanedUploads, openUploadCount, resetStoppingForTests } from "./agent";
import { getSourceRow } from "./service";
import { claimJob } from "./agent-claim";

vi.mock("../auth/resolve", () => import("../test/resolve-mock"));

const db = getDb();
const report = { agent: { version: "test" }, app: { name: "Example" }, database: true, volumes: [] };
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const runOf = async (id: string) => (await db.select().from(runs).where(eq(runs.id, id)))[0]!;
const waitFor = async (id: string, status: string) =>
  eventually(async () => {
    const run = await runOf(id);
    return run.status === status ? run : undefined;
  });

async function agent(trigger: "schedule" | "manual" = "schedule") {
  const admin = await createUser({ isSuperadmin: true });
  const created = await request("POST", "/api/v1/sources", {
    userId: admin.id,
    body: {
      name: "Example",
      kind: "app",
      schedule: { type: "daily", time: "02:00" },
      retention: DEFAULT_RETENTION,
    },
  });
  const sourceId = created.body.source.id as string;
  const token = created.body.token as string;
  const run = await createRun(db, { kind: "backup", sourceId, trigger });
  const poll = async (check = false) => {
    const response = await request("POST", "/api/agent/v1/poll", { token, body: { ...report, check } });
    expect(response.status).toBe(200);
    return response.body.job?.id as string | undefined;
  };
  const send = async (job: string, data: Buffer) =>
    (
      await request("PUT", `/api/agent/v1/jobs/${job}/parts/0`, {
        token,
        raw: data,
        headers: { "x-part-sha256": sha(data) },
      })
    ).status;
  const post = async (job: string, action: string, body: unknown) =>
    (await request("POST", `/api/agent/v1/jobs/${job}/${action}`, { token, body })).status;
  const complete = (job: string, data: Buffer) =>
    post(job, "complete", { parts: 1, bytes: data.length, sha256: sha(data) });
  const retry = async () => {
    const at = (await runOf(run.id)).lockRetryAt!;
    const clock = vi.spyOn(Date, "now").mockReturnValue(at.getTime());
    try {
      return (await poll())!;
    } finally {
      clock.mockRestore();
    }
  };
  return { sourceId, run, poll, send, complete, post, retry, admin };
}

let repository: restic.Repository;
let holder: ReturnType<typeof spawn> | undefined;
async function release(abandon = false) {
  if (!holder) return;
  const child = holder;
  holder = undefined;
  if (child.exitCode !== null || child.signalCode !== null) return;
  const ended = once(child, "close");
  child.kill(abandon ? "SIGKILL" : "SIGCONT");
  await ended;
}

/** Only signal our own child. Watch the private lock directory while check
 * waits to verify exclusivity, then inspect the encrypted lock with restic. */
async function holdExclusive() {
  holder = spawn(config().RESTIC_BINARY, ["check"], { env: restic.resticEnv(repository), stdio: "ignore" });
  for (let i = 0; i < 1000; i++) {
    const id = (await readdir(path.join(repository.url, "locks"))).find((name) =>
      /^[a-f0-9]{64}$/.test(name),
    );
    if (id) {
      expect(holder.kill("SIGSTOP")).toBe(true);
      const result = await restic.runRestic(repository, ["--no-lock", "cat", "lock", id]);
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout).exclusive).toBe(true);
      return id;
    }
    await wait(5);
  }
  throw new Error("The fixture did not acquire an exclusive lock");
}

async function assertSnapshot(sourceId: string, data: Buffer) {
  const snapshots = await restic.listSnapshots(repository);
  expect(snapshots).toHaveLength(1);
  const snapshot = snapshots[0]!;
  expect(snapshot.tags).toEqual([restic.sourceTag(sourceId)]);
  const { stream, done } = restic.dumpSnapshot(repository, { snapshotId: snapshot.id, path: "backup.tar" });
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  await done;
  expect(Buffer.concat(chunks).equals(data)).toBe(true);
}

describe("agent repository locks without worker execution", () => {
  beforeEach(async () => {
    await resetDatabase();
    repository = {
      url: await mkdtemp(path.join(os.tmpdir(), "agent-lock-")),
      password: randomBytes(24).toString("hex"),
      accessKeyId: "",
      secretAccessKey: "",
      region: "",
    };
    await restic.initRepository(repository);
    vi.spyOn(target, "openRepository").mockResolvedValue(repository);
  });
  afterEach(async () => {
    vi.useRealTimers();
    await release(true);
    await abortAllUploads();
    resetStoppingForTests();
    vi.restoreAllMocks();
    await rm(repository.url, { recursive: true, force: true });
  });

  it.runIf(process.platform === "linux")("a crashed web process cannot commit a partial stream", async () => {
    // Exit without finish() or abort() after an entire part reached restic.
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `
      import { startStreamBackup } from "./src/restic/restic.ts";
      const stream = await startStreamBackup(JSON.parse(process.env.TEST_REPOSITORY), {
        tag: "source:interrupted", filename: "backup.tar",
      });
      await stream.write(Buffer.alloc(1024 * 1024));
      process.exit(0);
    `,
      ],
      { env: { ...process.env, TEST_REPOSITORY: JSON.stringify(repository) }, stdio: "ignore" },
    );
    const [exit] = await once(child, "close");
    expect(exit).toBe(0);
    // A removable abandoned lock proves the child died before committing.
    expect(await restic.removeStaleLocks(repository)).toBe(1);
    expect(await restic.listSnapshots(repository)).toEqual([]);
  });

  it.each(["schedule", "manual"] as const)(
    "recovers the first %s upload and restores exactly its bytes",
    async (trigger) => {
      const id = await holdExclusive();
      await release(true);
      const a = await agent(trigger);
      expect(await a.poll(true)).toBeUndefined();
      expect(await locksOf(repository)).toEqual([id]);
      const job = await a.poll();
      expect(job).toBe(a.run.id);
      const data = randomBytes(1024 * 1024);
      expect(await a.send(job!, data)).toBe(204);
      expect(await a.complete(job!, data)).toBe(202);
      const saved = await waitFor(a.run.id, "succeeded");
      expect(saved.lockRetryAt).toBeNull();
      expect(saved.log.join(" ")).toContain("Removed 1 stale lock");
      expect(await locksOf(repository)).toEqual([]);
      await assertSnapshot(a.sourceId, data);
      expect(openUploadCount()).toBe(0);
    },
  );

  it("preserves a live exclusive lock, then retries identical totals with a fresh job and a live shared lock", async () => {
    const id = await holdExclusive();
    const a = await agent();
    const first = (await a.poll())!;
    const data = randomBytes(8192);
    expect(await a.send(first, data)).toBe(204);
    expect(await Promise.all([a.complete(first, data), a.complete(first, data)])).toEqual([202, 202]);
    const queued = await waitFor(a.run.id, "queued");
    expect(queued).toMatchObject({ error: LOCK_PENDING, queuedAt: a.run.queuedAt, upload: null });
    expect(queued.log.join(" ")).toMatch(/exit 11.*after \d+ ms/);
    const early = vi.spyOn(Date, "now").mockReturnValue(queued.lockRetryAt!.getTime() - 1);
    expect(await a.poll()).toBeUndefined();
    early.mockRestore();
    expect(await locksOf(repository)).toEqual([id]);
    expect(await restic.listSnapshots(repository)).toEqual([]);
    await release();
    const live = await restic.startStreamBackup(repository, { filename: "unused", tag: "source:other" });
    try {
      const shared = await eventually(async () => (await locksOf(repository))[0]);
      const retry = await a.retry();
      expect(retry).not.toBe(first);
      expect(await a.send(first, data)).toBe(410);
      expect(await a.post(first, "progress", { stage: "dump" })).toBe(410);
      expect(await a.post(first, "fail", { message: "The agent was stopped" })).toBe(204);
      expect(await a.complete(first, data)).toBe(202);
      expect(await a.send(retry, data)).toBe(204);
      expect(await a.complete(retry, data)).toBe(202);
      expect((await waitFor(a.run.id, "succeeded")).error).toBeNull();
      expect(await locksOf(repository)).toEqual([shared]);
      await assertSnapshot(a.sourceId, data);
    } finally {
      live.abort();
      await live.ended;
    }
  }, 50_000);

  it("rechecks a lock that appears after preflight and never replays the blocked write", async () => {
    const a = await agent();
    const cleanup = locks.clearStaleLocks;
    vi.spyOn(locks, "clearStaleLocks").mockImplementationOnce(async (...args) => {
      const result = await cleanup(...args);
      await holdExclusive();
      return result;
    });
    const first = (await a.poll())!;
    expect(await a.send(first, randomBytes(1024 * 1024))).toBe(410);
    const blocked = await waitFor(a.run.id, "queued");
    expect(blocked.error).toBe(LOCK_PENDING);
    await release(true);
    const retry = await a.retry();
    expect(retry).not.toBe(first);
    expect(await a.post(first, "fail", { message: "late failure" })).toBe(204);
    const data = randomBytes(4096);
    expect(await a.send(retry, data)).toBe(204);
    expect(await a.complete(retry, data)).toBe(202);
    expect((await waitFor(a.run.id, "succeeded")).log.join(" ")).toMatch(/Removed 1 stale lock/);
    await assertSnapshot(a.sourceId, data);
  }, 40_000);

  it("ends persistent contention after a single retry across a web restart", async () => {
    const id = await holdExclusive();
    const a = await agent();
    await a.poll();
    // Even an agent still preparing data must learn that the job ended.
    const queued = await waitFor(a.run.id, "queued");
    await abortAllUploads();
    resetStoppingForTests();
    await failOrphanedUploads(db);
    const retry = await a.retry();
    expect(retry).not.toBe(a.run.id);
    expect(await a.send(retry, randomBytes(1024 * 1024))).toBe(410);
    const failed = await waitFor(a.run.id, "failed");
    expect(failed).toMatchObject({
      error: LOCK_EXHAUSTED,
      lockRetryAt: queued.lockRetryAt,
      snapshotId: null,
    });
    expect(failed.log.join(" ")).toContain("Final status: failed. Lock retries used: 1");
    expect(JSON.stringify(failed)).not.toContain(repository.url);
    const view = await request("GET", `/api/v1/runs/${a.run.id}`, { userId: a.admin.id });
    expect(view.body.error).toBe(LOCK_EXHAUSTED);
    expect(await a.poll()).toBeUndefined();
    expect(await locksOf(repository)).toEqual([id]);
    expect(await restic.listSnapshots(repository)).toEqual([]);
    expect(openUploadCount()).toBe(0);
  }, 50_000);

  it("does not retry a manual job, an expired schedule, cancellation or a pipe error alone", async () => {
    // Drive the same terminal path used by an early restic exit, independent
    // of OS pipe timing. Concurrent cancellation must win over the lock.
    const manual = await agent("manual");
    const nearDeadline = await agent();
    const cancelled = await agent();
    const pipe = await agent();
    const agents = [manual, nearDeadline, cancelled, pipe];
    const children = agents.map(() => Promise.withResolvers<restic.BackupResult>());
    vi.spyOn(restic, "removeStaleLocks").mockResolvedValue(0);
    const start = vi.spyOn(restic, "startStreamBackup");
    for (const [i, a] of agents.entries()) {
      const result = children[i]!.promise;
      start.mockResolvedValueOnce({
        result,
        write: async () => undefined,
        finish: () => result,
        abort: () => undefined,
        ended: result.then(
          () => undefined,
          () => undefined,
        ),
      });
      expect(await a.poll()).toBe(a.run.id);
    }
    await requestCancel(db, cancelled.run.id);
    await db
      .update(runs)
      .set({ queuedAt: new Date(Date.now() - AGENT_PICKUP_MS + 1000) })
      .where(eq(runs.id, nearDeadline.run.id));
    for (const child of children.slice(0, 3))
      child.reject(new restic.ResticError(restic.REPOSITORY_LOCKED, 11));
    children[3]!.reject(Object.assign(new Error("/private token=fixture"), { code: "EPIPE" }));
    for (const a of agents) {
      const run = await waitFor(a.run.id, a === cancelled ? "cancelled" : "failed");
      expect(run.lockRetryAt).toBeNull();
      expect(run.error).toBe(
        a === cancelled
          ? "Cancelled by an admin"
          : a === pipe
            ? "The backup stream failed"
            : restic.REPOSITORY_LOCKED,
      );
      expect(await a.poll()).toBeUndefined();
    }
    expect(openUploadCount()).toBe(0);
  });

  it("never sends EOF for an empty archive, even with matching totals", async () => {
    const a = await agent();
    const job = (await a.poll())!;
    expect(await a.post(job, "complete", { parts: 0, bytes: 0, sha256: sha(Buffer.alloc(0)) })).toBe(422);
    expect((await runOf(a.run.id)).status).toBe("failed");
    expect(await restic.listSnapshots(repository)).toEqual([]);
  });

  it("shares overlapping cleanup, ignores duplicate polls, and defers slow work without reserving runs", async () => {
    const a = await agent();
    const b = await agent();
    const delay = Promise.withResolvers<number>();
    const unlock = vi.spyOn(restic, "removeStaleLocks").mockReturnValueOnce(delay.promise);
    const check = vi.spyOn(locks, "clearStaleLocks");
    const polls = [a.poll(), a.poll(), b.poll()];
    await eventually(async () =>
      check.mock.calls.length === 2 && unlock.mock.calls.length ? true : undefined,
    );
    expect(unlock).toHaveBeenCalledTimes(1);
    expect((await runOf(a.run.id)).status).toBe("queued");
    const maintenance = await createRun(db, { kind: "maintenance", sourceId: null, trigger: "manual" });
    expect((await claimNextRun(db))?.id).toBe(maintenance.id);
    await requestCancel(db, a.run.id);
    delay.resolve(0);
    expect(await Promise.all(polls)).toEqual([undefined, undefined, undefined]);
    expect((await runOf(a.run.id)).status).toBe("cancelled");
    expect((await runOf(b.run.id)).status).toBe("queued");
    expect(await b.poll()).toBeUndefined();
    expect(unlock).toHaveBeenCalledTimes(1);
    await finishRun(db, maintenance.id, { status: "cancelled", error: "test" });
    const slow = Promise.withResolvers<number>();
    unlock.mockReturnValueOnce(slow.promise);
    const source = await getSourceRow(db, b.sourceId);
    // Simulate the poll having already spent its waiting budget.
    expect(await claimJob(db, source, Date.now() - 36_000)).toBe("deferred");
    expect(openUploadCount()).toBe(0);
    slow.resolve(0);
    const next = await Promise.all([b.poll(), b.poll()]);
    expect(next.filter(Boolean)).toEqual([b.run.id]);
    expect(unlock).toHaveBeenCalledTimes(2);
    expect(openUploadCount()).toBe(1);
    await createRun(db, { kind: "maintenance", sourceId: null, trigger: "manual" });
    expect(await claimNextRun(db)).toBeNull();
  });

  it("retains a safe cleanup failure, permits parallel uploads, and never claims an expired retry", async () => {
    const a = await agent();
    const b = await agent();
    const unlock = vi
      .spyOn(restic, "removeStaleLocks")
      .mockRejectedValue(new restic.ResticError("owner@example.org /private token=fixture", 12));
    expect(await Promise.all([a.poll(), b.poll()])).toEqual([a.run.id, b.run.id]);
    expect(openUploadCount()).toBe(2);
    const log = (await runOf(a.run.id)).log.join(" ");
    expect(log).toContain("password was rejected");
    expect(log).not.toMatch(/owner|private|fixture/);
    await abortAllUploads();
    resetStoppingForTests();
    unlock.mockClear();
    await db
      .update(runs)
      .set({ lockRetryAt: new Date(Date.now() - 660_000), error: LOCK_PENDING })
      .where(eq(runs.id, a.run.id));
    expect(await a.poll()).toBeUndefined();
    await expireAgentRuns(db);
    expect((await runOf(a.run.id)).error).toBe(LOCK_EXPIRED);
    expect(await a.poll()).toBeUndefined();
    expect(unlock).not.toHaveBeenCalled();
  });

  it("keeps crash and lock budgets independent and refuses to replay an uncertain save", async () => {
    const a = await agent();
    const b = await agent();
    const time = new Date();
    await db.update(runs).set({ status: "running", startedAt: time, lockRetryAt: time, error: LOCK_PENDING });
    await db
      .update(runs)
      .set({ upload: { parts: 1, bytes: 15, lastActivityAt: time.toISOString(), saving: true } })
      .where(eq(runs.id, b.run.id));
    await failOrphanedUploads(db);
    expect(await runOf(a.run.id)).toMatchObject({
      trigger: "retry",
      status: "queued",
      lockRetryAt: time,
      queuedAt: a.run.queuedAt,
    });
    expect(await runOf(b.run.id)).toMatchObject({ status: "failed", error: SAVE_UNCERTAIN });
    expect(await b.poll()).toBeUndefined();
  });
});
