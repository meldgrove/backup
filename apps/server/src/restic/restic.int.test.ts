import { beforeEach, describe, expect, it } from "vitest";
import { getDb } from "../db/client";
import { openRepository } from "../target/target";
import { createUser, eventually, leaveStaleLock, locksOf, resetDatabase, setUpTarget } from "../test/helpers";
import { DEFAULT_RETENTION } from "@backup/shared/api/schedule";
import {
  forgetByPolicy,
  listSnapshots,
  removeStaleLocks,
  runRestic,
  startStreamBackup,
  type Repository,
} from "./restic";

describe("a stream backup", () => {
  beforeEach(resetDatabase);

  it("saves no snapshot when it is stopped before the end, whatever it read", async () => {
    await setUpTarget(await createUser());
    const repository = await openRepository(getDb());
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const backup = await startStreamBackup(repository, { tag: "source:aborted", filename: "backup.tar" });
      await backup.write(Buffer.alloc(256 * 1024, attempt));
      backup.abort();
      await backup.ended;
    }
    expect(await listSnapshots(repository, "source:aborted")).toEqual([]);

    const complete = await startStreamBackup(repository, { tag: "source:complete", filename: "backup.tar" });
    await complete.write(Buffer.alloc(1024, 1));
    const result = await complete.finish();
    expect(result.snapshotId).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("stale locks", () => {
  beforeEach(resetDatabase);

  it("removes the lock of a restic that was killed, never the lock of one that runs", async () => {
    await setUpTarget(await createUser());
    const repository = await openRepository(getDb());
    await leaveStaleLock(repository);
    const live = await startStreamBackup(repository, { tag: "source:live", filename: "backup.tar" });
    await eventually(async () => ((await locksOf(repository)).length === 2 ? true : undefined));

    expect(await removeStaleLocks(repository)).toBe(1);
    expect(await locksOf(repository)).toHaveLength(1);
    await live.write(Buffer.alloc(1024, 1));
    expect((await live.finish()).snapshotId).toMatch(/^[0-9a-f]{64}$/);
    expect(await locksOf(repository)).toEqual([]);
    expect(await removeStaleLocks(repository)).toBe(0);
  });
});

/** A snapshot of the tag taken at the given time. */
async function snapshotAt(repository: Repository, tag: string, time: string) {
  const result = await runRestic(repository, [
    "backup",
    "--tag",
    tag,
    "--time",
    time,
    "--stdin-filename",
    "backup.tar",
    "--stdin-from-command",
    "--",
    "printf",
    time,
  ]);
  expect(result.code).toBe(0);
}

describe("retention", () => {
  beforeEach(resetDatabase);

  it("keeps the last N snapshots and the newest of each of the last N hours", async () => {
    await setUpTarget(await createUser());
    const repository = await openRepository(getDb());
    const tag = "source:hourly";
    // An hour apart on one day (restic reads --time in local time).
    for (const hour of [1, 2, 3, 4, 5]) await snapshotAt(repository, tag, `2026-11-20 0${hour}:00:00`);
    const times = async () => (await listSnapshots(repository, tag)).map((item) => item.time);
    const newestFirst = await times();
    expect(newestFirst).toHaveLength(5);
    const none = { ...DEFAULT_RETENTION, daily: 0, weekly: 0, monthly: 0 };

    await forgetByPolicy(repository, { tag, retention: { ...none, last: 4 } });
    expect(await times()).toEqual(newestFirst.slice(0, 4));
    await forgetByPolicy(repository, { tag, retention: { ...none, hourly: 3 } });
    expect(await times()).toEqual(newestFirst.slice(0, 3));
    // Days keep one snapshot a day. (While fewer days than kept have
    // snapshots, restic also keeps the oldest one, so this keeps 1 day.)
    await forgetByPolicy(repository, { tag, retention: { ...none, daily: 1 } });
    expect(await times()).toEqual(newestFirst.slice(0, 1));
  });
});
