import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AwsClient } from "aws4fetch";
import { desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_RETENTION } from "@backups/shared/api/schedule";
import { getDb } from "../db/client";
import { runs, settings } from "../db/schema";
import { resetConfigForTests } from "../config";
import { readSetting, writeSetting } from "../core/settings";
import {
  backupCommandOutput,
  checkRepository,
  prune,
  runRestic,
  sourceTag,
  type Repository,
} from "../restic/restic";
import { openRepository } from "../target/target";
import { createUser, request, resetDatabase, setUpTarget, TEST_S3 } from "../test/helpers";
import { executeNext } from "./execute";
import { LISTED_SNAPSHOTS_KEY } from "./listed-snapshots";
import { forgetDeletedSources, queueForget } from "./maintenance";

vi.mock("../auth/resolve", () => import("../test/resolve-mock"));

/*
 * A bucket that leaves stored files out of its listing for a while: the
 * files are hidden here by deleting them (a delete marker in the versioned
 * test bucket) and put back later with their content.
 */
const s3 = new AwsClient({
  accessKeyId: TEST_S3.accessKeyId,
  secretAccessKey: TEST_S3.secretAccessKey,
  service: "s3",
  region: TEST_S3.region,
});
const objectUrl = (key: string) => `${TEST_S3.endpoint}/${TEST_S3.bucket}/${key}`;

async function put(key: string, content: Uint8Array) {
  const response = await s3.fetch(objectUrl(key), {
    method: "PUT",
    body: content,
    headers: { "Content-MD5": createHash("md5").update(content).digest("base64") },
  });
  expect(response.status).toBe(200);
}

/** Hides a file; returns how to show it again. */
async function hide(key: string): Promise<() => Promise<void>> {
  const response = await s3.fetch(objectUrl(key));
  expect(response.status).toBe(200);
  const content = new Uint8Array(await response.arrayBuffer());
  const deleted = await s3.fetch(objectUrl(key), { method: "DELETE" });
  expect(deleted.status).toBe(204);
  return () => put(key, content);
}

async function list(repository: Repository, type: "packs" | "index" | "snapshots") {
  const result = await runRestic(repository, ["list", type, "--no-lock"]);
  expect(result.code).toBe(0);
  return result.stdout.split("\n").filter(Boolean).sort();
}

const RANDOM_DATA = ["sh", "-c", "head -c 300000 /dev/urandom"];

/** Queues an upkeep and runs its backup of this app, whose snapshot the bucket then leaves out of its listing. */
async function hideNextBackup(admin: { id: string }, prefix: string) {
  const started = await request("POST", "/api/v1/maintenance/run", { userId: admin.id, body: {} });
  expect(started.status).toBe(202);
  expect(await executeNext(getDb())).toBe(true);
  const [run] = await getDb()
    .select()
    .from(runs)
    .where(eq(runs.kind, "self"))
    .orderBy(desc(runs.queuedAt))
    .limit(1);
  expect(run!.snapshotId).toMatch(/^[0-9a-f]{64}$/);
  return { saved: run!.snapshotId!, show: await hide(`${prefix}/snapshots/${run!.snapshotId}`) };
}

/** Runs the queued upkeep. */
async function finishUpkeep() {
  expect(await executeNext(getDb())).toBe(true);
  const [run] = await getDb()
    .select()
    .from(runs)
    .where(eq(runs.kind, "maintenance"))
    .orderBy(desc(runs.queuedAt))
    .limit(1);
  return run!;
}

async function runUpkeep(admin: { id: string }) {
  const started = await request("POST", "/api/v1/maintenance/run", { userId: admin.id, body: {} });
  expect(started.status).toBe(202);
  expect(await executeNext(getDb())).toBe(true); // this app's own backup
  expect(await executeNext(getDb())).toBe(true); // the upkeep
  const done = await getDb().select().from(runs).where(eq(runs.kind, "maintenance"));
  return done.find((run) => run.id === started.body.id)!;
}

// Several upkeeps per test, each with restic and S3 calls.
describe("the upkeep", { timeout: 120_000 }, () => {
  beforeAll(async () => {
    // pg_dump's stand-in writes new data each time, so each backup of this app gets pack files of its own.
    const directory = await mkdtemp(path.join(os.tmpdir(), "backup-pgdump-"));
    const script = path.join(directory, "pg_dump");
    await writeFile(script, "#!/bin/sh\nhead -c 300000 /dev/urandom\n");
    await chmod(script, 0o755);
    process.env.PG_DUMP_BINARY = script;
    resetConfigForTests();
  });
  afterAll(() => {
    delete process.env.PG_DUMP_BINARY;
    resetConfigForTests();
  });
  beforeEach(resetDatabase);

  it("puts back pack files that a prune removed while the bucket did not list their snapshot", async () => {
    const admin = await createUser({ isSuperadmin: true });
    const { prefix } = await setUpTarget(admin);
    const repository = await openRepository(getDb());
    await backupCommandOutput(repository, {
      tag: sourceTag(randomUUID()),
      filename: "data.bin",
      command: RANDOM_DATA,
    });
    const packs = await list(repository, "packs");
    expect(packs.length).toBeGreaterThan(0);

    // The bucket leaves the snapshot and its index out of its listing: prune removes the packs.
    const [snapshot] = await list(repository, "snapshots");
    const [index] = await list(repository, "index");
    const showSnapshot = await hide(`${prefix}/snapshots/${snapshot}`);
    const showIndex = await hide(`${prefix}/index/${index}`);
    await prune(repository);
    expect(await list(repository, "packs")).toEqual([]);
    // Then it lists them again: the index names packs that are gone.
    await showSnapshot();
    await showIndex();
    const damaged = await checkRepository(repository);
    expect(damaged.ok).toBe(false);
    expect(damaged.missingPacks.sort()).toEqual(packs);

    const upkeep = await runUpkeep(admin);
    expect(upkeep.error).toBeNull();
    expect(upkeep.status).toBe("warning");
    expect(upkeep.warnings).toContain(
      `Put back ${packs.length} lost data file(s) from the bucket's earlier versions`,
    );
    expect(upkeep.log.join("\n")).toMatch(/data file\(s\) are missing: putting them back/);
    const target = await request("GET", "/api/v1/target", { userId: admin.id });
    expect(target.body.lastCheck).toMatchObject({ ok: true });
    // Every byte of the snapshot can be read again.
    const verified = await runRestic(repository, ["check", "--read-data", "--no-lock"]);
    expect(verified.stderr).toBe("");
    expect(verified.code).toBe(0);
  });

  it("removes no data while the bucket does not list a snapshot a backup saved", async () => {
    const admin = await createUser({ isSuperadmin: true });
    const { prefix } = await setUpTarget(admin);
    const repository = await openRepository(getDb());
    expect((await runUpkeep(admin)).status).toBe("succeeded");
    expect(
      (await readSetting<{ snapshots: unknown[] }>(getDb(), LISTED_SNAPSHOTS_KEY))?.snapshots,
    ).toHaveLength(1);

    const { saved, show } = await hideNextBackup(admin, prefix);
    const packs = await list(repository, "packs");
    const blocked = await finishUpkeep();
    expect(blocked.status).toBe("failed");
    expect(blocked.error).toBe(
      `The bucket does not list 1 snapshot(s) the app knows of: ${saved.slice(0, 8)} (this app). ` +
        "Prune was skipped, so that no data is removed; the next upkeep checks again",
    );
    expect(blocked.log.join("\n")).not.toMatch(/Applying retention|Removing data/);
    expect(await list(repository, "packs")).toEqual(packs);

    // Listed again: the snapshot is whole, and the upkeep goes on as usual.
    await show();
    const dumped = await runRestic(repository, ["dump", "--no-lock", saved, "/backups.dump"]);
    expect(dumped.code).toBe(0);
    expect(dumped.stdout.length).toBeGreaterThan(0);
    const next = await runUpkeep(admin);
    expect(next.error).toBeNull();
    expect(next.status).toBe("succeeded");
    expect(next.log.join("\n")).toMatch(/Removing data no snapshot uses/);
  });

  it("knows the snapshots saved since the previous upkeep before it stored a listing", async () => {
    const admin = await createUser({ isSuperadmin: true });
    const { prefix } = await setUpTarget(admin);
    expect((await runUpkeep(admin)).status).toBe("succeeded");
    // As after the update that brought the stored listing.
    await getDb().delete(settings).where(eq(settings.key, LISTED_SNAPSHOTS_KEY));

    const { saved } = await hideNextBackup(admin, prefix);
    const blocked = await finishUpkeep();
    expect(blocked.status).toBe("failed");
    expect(blocked.error).toMatch(
      new RegExp(`does not list 1 snapshot\\(s\\) the app knows of: ${saved.slice(0, 8)}`),
    );
  });

  it("does not miss the snapshots it forgot before it was cut short", async () => {
    const admin = await createUser({ isSuperadmin: true });
    await setUpTarget(admin);
    const repository = await openRepository(getDb());
    const tag = sourceTag(randomUUID());
    await backupCommandOutput(repository, { tag, filename: "data.bin", command: RANDOM_DATA });
    expect((await runUpkeep(admin)).status).toBe("succeeded");

    // The source was deleted with its snapshots: an upkeep forgets them, then the worker restarts.
    await queueForget(getDb(), tag, repository.url);
    expect(await forgetDeletedSources(getDb(), repository)).toEqual([]);
    const next = await runUpkeep(admin);
    expect(next.error).toBeNull();
    expect(next.status).toBe("succeeded");
  });

  it("removes data again after a week, and puts it back once the snapshot is listed again", async () => {
    const admin = await createUser({ isSuperadmin: true });
    const { prefix } = await setUpTarget(admin);
    const repository = await openRepository(getDb());
    expect((await runUpkeep(admin)).status).toBe("succeeded");
    // A source's backup (as its agent saves one); as in the incident, the bucket then leaves its
    // snapshot and the index that names its packs out of the listing.
    const created = await request("POST", "/api/v1/sources", {
      userId: admin.id,
      body: {
        kind: "app",
        name: "Timesheets",
        schedule: { type: "hourly", every: 1, minute: 0 },
        retention: DEFAULT_RETENTION,
      },
    });
    const sourceId = created.body.source.id as string;
    const indexes = await list(repository, "index");
    const backup = await backupCommandOutput(repository, {
      tag: sourceTag(sourceId),
      filename: "backup.tar",
      command: RANDOM_DATA,
    });
    const saved = backup.snapshotId;
    await getDb().insert(runs).values({
      kind: "backup",
      sourceId,
      trigger: "manual",
      status: "succeeded",
      startedAt: new Date(),
      finishedAt: new Date(),
      snapshotId: saved,
    });
    const shows = [await hide(`${prefix}/snapshots/${saved}`)];
    for (const index of await list(repository, "index")) {
      if (!indexes.includes(index)) shows.push(await hide(`${prefix}/index/${index}`));
    }
    expect(shows).toHaveLength(2);
    const blocked = await runUpkeep(admin);
    expect(blocked.status).toBe("failed");
    expect(blocked.error).toMatch(new RegExp(`knows of: ${saved.slice(0, 8)} \\(Timesheets\\)`));

    // Missing for more than a week: it no longer holds prune back.
    const record = await readSetting<{ missingSince: Record<string, string> }>(getDb(), LISTED_SNAPSHOTS_KEY);
    expect(Object.keys(record!.missingSince)).toEqual([saved]);
    await writeSetting(getDb(), LISTED_SNAPSHOTS_KEY, {
      ...record,
      missingSince: { [saved]: new Date(Date.now() - 8 * 86_400_000).toISOString() },
    });
    const late = await runUpkeep(admin);
    expect(late.error).toBeNull();
    expect(late.warnings).toContain(
      "1 snapshot(s) have been missing from the bucket's listing for more than 7 days; they no longer hold prune back",
    );
    expect(late.log.join("\n")).toMatch(/Removing data no snapshot uses \(prune\)/);

    // The snapshot and the index show up again: the packs come back from the bucket's earlier versions.
    for (const showAgain of shows) await showAgain();
    expect((await checkRepository(repository)).missingPacks.length).toBeGreaterThan(0);
    const repaired = await runUpkeep(admin);
    expect(repaired.error).toBeNull();
    expect(repaired.status).toBe("warning");
    expect(repaired.warnings.join("\n")).toMatch(/Put back \d+ lost data file\(s\)/);
    const verified = await runRestic(repository, ["check", "--read-data", "--no-lock"]);
    expect(verified.code).toBe(0);
  });
});
