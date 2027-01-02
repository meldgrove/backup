import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_RETENTION } from "@backup/shared/api/schedule";
import { getDb } from "../db/client";
import { runs, sources } from "../db/schema";
import { resetConfigForTests } from "../config";
import { listSnapshots, runRestic, SELF_TAG } from "../restic/restic";
import { SAVE_UNCERTAIN } from "../runs/agent-policy";
import { requestCancel } from "../runs/service";
import { openRepository } from "../target/target";
import {
  createUser,
  eventually,
  leaveStaleLock,
  locksOf,
  request,
  resetDatabase,
  setUpTarget,
} from "../test/helpers";
import { claimNextRun, executeNext, failInterruptedRuns, pgEnv } from "./execute";
import { AGENT_PICKUP_MS, expireAgentRuns, planRuns } from "./scheduler";

vi.mock("../auth/resolve", () => import("../test/resolve-mock"));

describe("the worker", () => {
  beforeAll(async () => {
    // A stand-in for pg_dump: the plumbing (restic --stdin-from-command, libpq's
    // settings in the environment) is what this test checks.
    const directory = await mkdtemp(path.join(os.tmpdir(), "backup-pgdump-"));
    const script = path.join(directory, "pg_dump");
    await writeFile(script, '#!/bin/sh\nprintf "dump of %s as %s\\n" "$PGDATABASE" "$PGUSER"\n');
    await chmod(script, 0o755);
    process.env.PG_DUMP_BINARY = script;
    resetConfigForTests();
  });
  afterAll(() => {
    delete process.env.PG_DUMP_BINARY;
    resetConfigForTests();
  });
  beforeEach(resetDatabase);

  it("plans a backup when its time comes, once", async () => {
    const admin = await createUser({ isSuperadmin: true });
    const created = await request("POST", "/api/v1/sources", {
      userId: admin.id,
      body: {
        kind: "app",
        name: "Logbook",
        schedule: { type: "hourly", every: 1, minute: 0 },
        retention: DEFAULT_RETENTION,
      },
    });
    const id = created.body.source.id as string;
    const next = new Date(created.body.source.nextRunAt as string);
    await planRuns(getDb(), new Date(next.getTime() - 1000));
    expect(await getDb().select().from(runs)).toHaveLength(0);
    await planRuns(getDb(), new Date(next.getTime() + 1000));
    await planRuns(getDb(), new Date(next.getTime() + 2000));
    const planned = await getDb().select().from(runs).where(eq(runs.kind, "backup"));
    expect(planned).toHaveLength(1);
    expect(planned[0]).toMatchObject({ sourceId: id, status: "queued", trigger: "schedule" });
    const [source] = await getDb().select().from(sources).where(eq(sources.id, id));
    expect(source!.nextRunAt!.getTime()).toBe(next.getTime() + 3_600_000);

    // The worker never takes an app's job: that is the agent's.
    expect(await claimNextRun(getDb())).toBeNull();
    await expireAgentRuns(getDb(), new Date(Date.now() + AGENT_PICKUP_MS + 60_000));
    const [expired] = await getDb().select().from(runs).where(eq(runs.id, planned[0]!.id));
    expect(expired!.status).toBe("failed");
    expect(expired!.error).toMatch(/did not ask for the job/);
  });

  it("claims nothing when it is stopped while it looks for work", async () => {
    const [queued] = await getDb()
      .insert(runs)
      .values({ kind: "self", sourceId: null, trigger: "manual" })
      .returning();
    const stop = new AbortController();
    const step = executeNext(getDb(), stop.signal);
    stop.abort();
    expect(await step).toBe(false);
    expect(await getDb().select().from(runs)).toEqual([queued]);
  });

  it("backs up its own database, then runs the upkeep", async () => {
    const admin = await createUser({ isSuperadmin: true });
    await setUpTarget(admin);
    const started = await request("POST", "/api/v1/maintenance/run", { userId: admin.id, body: {} });
    expect(started.status).toBe(202);
    expect(started.body).toMatchObject({ kind: "maintenance", status: "queued" });

    expect(await executeNext(getDb())).toBe(true);
    const [self] = await getDb().select().from(runs).where(eq(runs.kind, "self"));
    expect(self).toMatchObject({ status: "succeeded" });
    const repository = await openRepository(getDb());
    const snapshots = await listSnapshots(repository, SELF_TAG);
    expect(snapshots).toHaveLength(1);

    expect(await executeNext(getDb())).toBe(true);
    const [upkeep] = await getDb().select().from(runs).where(eq(runs.kind, "maintenance"));
    expect(upkeep!.error).toBeNull();
    expect(upkeep!.status).toBe("succeeded");
    expect(upkeep!.log.join("\n")).toMatch(/Upkeep done/);
    const target = await request("GET", "/api/v1/target", { userId: admin.id });
    expect(target.body.lastCheck).toMatchObject({ ok: true });
    expect(target.body.stats.snapshots).toBe(1);
    expect(target.body.stats.storedBytes).toBeGreaterThan(0);

    const dashboard = await request("GET", "/api/v1/dashboard", { userId: admin.id });
    expect(dashboard.body.selfBackup).toMatchObject({ status: "succeeded", sourceName: "Meldgrove Backup" });
    expect(dashboard.body.maintenance).toMatchObject({
      status: "succeeded",
      sourceName: "Repository upkeep",
    });
    expect(dashboard.body.attention.map((item: { message: string }) => item.message)).toEqual(
      expect.arrayContaining([expect.stringMatching(/recovery kit/)]),
    );
  });

  it("removes a stale lock before a run, so the upkeep does not wait for it", async () => {
    const admin = await createUser({ isSuperadmin: true });
    await setUpTarget(admin);
    const repository = await openRepository(getDb());
    // A backup's lock that no restic holds any more; prune needs the repository to
    // itself and would wait for the lock for up to 2 hours, holding back the backups.
    await leaveStaleLock(repository);
    const [queued] = await getDb()
      .insert(runs)
      .values({ kind: "maintenance", sourceId: null, trigger: "manual" })
      .returning();

    // Still waiting after 20 seconds, the upkeep would stop and go back into the queue.
    await executeNext(getDb(), AbortSignal.timeout(20_000));
    const [upkeep] = await getDb().select().from(runs).where(eq(runs.id, queued!.id));
    expect(upkeep).toMatchObject({ status: "succeeded", error: null });
    expect(upkeep!.log.join("\n")).toMatch(/Removed 1 stale lock\(s\) from the repository/);
    expect(await locksOf(repository)).toEqual([]);
  }, 60_000);

  it("ends a run that was left running, so the next ones start", async () => {
    // As after a database outage at the end of a run: its end was never saved.
    const [stuck] = await getDb()
      .insert(runs)
      .values({ kind: "self", sourceId: null, trigger: "schedule", status: "running", startedAt: new Date() })
      .returning();
    await getDb().insert(runs).values({ kind: "maintenance", sourceId: null, trigger: "schedule" });

    expect(await executeNext(getDb())).toBe(true);
    const [self] = await getDb().select().from(runs).where(eq(runs.id, stuck!.id));
    expect(self).toMatchObject({ status: "failed", error: expect.stringMatching(/could not be saved/) });
    // The upkeep was claimed (it fails here for lack of a target).
    const [upkeep] = await getDb().select().from(runs).where(eq(runs.kind, "maintenance"));
    expect(upkeep!.status).toBe("failed");
    expect(upkeep!.error).toMatch(/Set up the target/);
  });

  it("ends a cancelled run as cancelled, also when its end was never saved", async () => {
    const admin = await createUser({ isSuperadmin: true });
    const created = await request("POST", "/api/v1/sources", {
      userId: admin.id,
      body: {
        kind: "app",
        name: "Logbook",
        schedule: { type: "daily", time: "02:00" },
        retention: DEFAULT_RETENTION,
      },
    });
    const sourceId = created.body.source.id as string;
    const running = { trigger: "schedule", status: "running", startedAt: new Date() } as const;
    const upload = { parts: 1, bytes: 15, lastActivityAt: new Date(Date.now() - 66 * 60_000).toISOString() };
    const ids = await getDb()
      .insert(runs)
      .values([
        { ...running, kind: "self", sourceId: null, cancelRequested: true },
        { ...running, kind: "backup", sourceId, upload, cancelRequested: true },
        { ...running, kind: "backup", sourceId, upload },
        { ...running, kind: "backup", sourceId, upload: { ...upload, saving: true } },
        {
          ...running,
          kind: "backup",
          sourceId,
          upload: { ...upload, lastActivityAt: new Date().toISOString() },
        },
      ])
      .returning({ id: runs.id });

    await executeNext(getDb());
    await expireAgentRuns(getDb());
    const rows = new Map((await getDb().select().from(runs)).map((run) => [run.id, run]));
    expect(ids.map(({ id }) => [rows.get(id)!.status, rows.get(id)!.error])).toEqual([
      ["cancelled", "Cancelled by an admin"],
      ["cancelled", "Cancelled by an admin"],
      ["failed", "The agent stopped sending"],
      ["failed", SAVE_UNCERTAIN],
      ["running", null],
    ]);
  });

  it("ends a run as cancelled when the cancellation is saved while the run ends", async () => {
    const db = getDb();
    const [run] = await db
      .insert(runs)
      .values({ kind: "self", sourceId: null, trigger: "schedule", status: "running", startedAt: new Date() })
      .returning();
    let ending: Promise<void> | undefined;
    await db.transaction(async (tx) => {
      await requestCancel(tx, run!.id);
      ending = failInterruptedRuns(db, "lost_end");
      // Long enough to reach the run that this transaction holds.
      await sleep(500);
    });
    await ending;
    const [ended] = await db.select().from(runs).where(eq(runs.id, run!.id));
    expect(ended!.status).toBe("cancelled");
  });

  it("queues a scheduled run again once that a crashed worker left running", async () => {
    const [scheduled] = await getDb()
      .insert(runs)
      .values({ kind: "self", sourceId: null, trigger: "schedule", status: "running", startedAt: new Date() })
      .returning();
    const [manual] = await getDb()
      .insert(runs)
      .values({
        kind: "maintenance",
        sourceId: null,
        trigger: "manual",
        status: "running",
        startedAt: new Date(),
      })
      .returning();
    const [cancelling] = await getDb()
      .insert(runs)
      .values({
        kind: "maintenance",
        sourceId: null,
        trigger: "schedule",
        status: "running",
        startedAt: new Date(),
        cancelRequested: true,
      })
      .returning();

    await failInterruptedRuns(getDb(), "restart");
    const row = async (id: string) => (await getDb().select().from(runs).where(eq(runs.id, id)))[0]!;
    const requeued = await row(scheduled!.id);
    expect(requeued).toMatchObject({ status: "queued", trigger: "retry", startedAt: null, error: null });
    expect(requeued.queuedAt.getTime()).toBeGreaterThan(scheduled!.queuedAt.getTime() - 1);
    expect(requeued.log.join("\n")).toMatch(/The worker restarted during the run; queued again/);
    expect(await row(manual!.id)).toMatchObject({
      status: "failed",
      error: "The worker restarted during the run",
    });
    expect(await row(cancelling!.id)).toMatchObject({ status: "cancelled", error: "Cancelled by an admin" });

    // The retry runs; a second restart during it ends it.
    expect((await claimNextRun(getDb()))!.id).toBe(scheduled!.id);
    await failInterruptedRuns(getDb(), "restart");
    expect(await row(scheduled!.id)).toMatchObject({
      status: "failed",
      trigger: "retry",
      error: "The worker restarted during the run",
    });
  });

  it("stops the run when the worker stops, and queues it again each time, whatever its trigger", async () => {
    const admin = await createUser({ isSuperadmin: true });
    await setUpTarget(admin);
    // A pg_dump that takes long: the worker stops while restic reads it. Like a real
    // pg_dump, it writes all the time, so it ends once restic stopped reading.
    const directory = await mkdtemp(path.join(os.tmpdir(), "backup-pgdump-"));
    const slow = path.join(directory, "pg_dump");
    await writeFile(slow, "#!/bin/sh\nwhile :; do echo row; sleep 0.1; done\n");
    await chmod(slow, 0o755);
    const fast = process.env.PG_DUMP_BINARY;
    process.env.PG_DUMP_BINARY = slow;
    resetConfigForTests();
    try {
      // An admin's "Back up now": a deploy is no reason for it to fail.
      const [queued] = await getDb()
        .insert(runs)
        .values({ kind: "self", sourceId: null, trigger: "manual" })
        .returning();
      const runOf = async () => (await getDb().select().from(runs).where(eq(runs.id, queued!.id)))[0]!;
      // Two deploys, one after the other, while the run executes.
      for (const deploy of [1, 2]) {
        const stop = new AbortController();
        const executing = executeNext(getDb(), stop.signal);
        await eventually(async () => {
          const run = await runOf();
          const dumping = run.log.filter((line) => line.endsWith("Dumping this app's database"));
          return run.status === "running" && dumping.length === deploy ? true : undefined;
        });
        // Give restic a moment to start pg_dump and take its lock.
        await new Promise((resolve) => setTimeout(resolve, 1500));
        stop.abort();
        expect(await executing).toBe(false);
        const run = await runOf();
        expect(run).toMatchObject({ status: "queued", trigger: "manual", startedAt: null, error: null });
        const requeued = run.log.filter((line) =>
          line.endsWith("The worker stopped during the run; queued again"),
        );
        expect(requeued).toHaveLength(deploy);
        // restic stopped cleanly: it left no lock that would hold back the next run.
        const locks = await runRestic(await openRepository(getDb()), ["list", "locks", "--no-lock"]);
        expect(locks.stdout.trim()).toBe("");
        // A stopped worker claims nothing more.
        expect(await executeNext(getDb(), stop.signal)).toBe(false);
      }
    } finally {
      process.env.PG_DUMP_BINARY = fast;
      resetConfigForTests();
    }
  });

  it("passes the database settings to pg_dump in the environment, decoded", () => {
    expect(pgEnv("postgres://back%40ups:p%40ss%3Aword@db.example.org:6543/my_db?sslmode=require")).toEqual({
      PGHOST: "db.example.org",
      PGPORT: "6543",
      PGUSER: "back@ups",
      PGPASSWORD: "p@ss:word",
      PGDATABASE: "my_db",
      PGSSLMODE: "require",
    });
  });
});
