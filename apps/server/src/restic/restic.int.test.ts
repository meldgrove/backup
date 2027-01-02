import { beforeEach, describe, expect, it } from "vitest";
import { getDb } from "../db/client";
import { applyRetention } from "../worker/maintenance";
import { openRepository } from "../target/target";
import { createUser, eventually, leaveStaleLock, locksOf, resetDatabase, setUpTarget } from "../test/helpers";
import { DEFAULT_RETENTION, type Retention } from "@backup/shared/api/schedule";
import {
  expiredSnapshots,
  forgetSnapshots,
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
    const apply = async (retention: Retention) =>
      forgetSnapshots(
        repository,
        (await expiredSnapshots(repository, { tags: [tag], retention })).map(({ id }) => id),
      );

    await apply({ ...none, last: 4 });
    expect(await times()).toEqual(newestFirst.slice(0, 4));
    await apply({ ...none, hourly: 3 });
    expect(await times()).toEqual(newestFirst.slice(0, 3));
    // Days keep one snapshot a day. (While fewer days than kept have
    // snapshots, restic also keeps the oldest one, so this keeps 1 day.)
    await apply({ ...none, daily: 1 });
    expect(await times()).toEqual(newestFirst.slice(0, 1));
  });

  it("applies each source's own retention, in one go for sources that share it", async () => {
    await setUpTarget(await createUser());
    const repository = await openRepository(getDb());
    const none = { last: 0, hourly: 0, daily: 0, weekly: 0, monthly: 0, yearly: 0 };
    const tagged = [
      // Saved before `last` and `hourly` existed: the same policy as the next one.
      { tag: "source:a", name: "A", retention: { daily: 1, weekly: 0, monthly: 0, yearly: 0 } },
      { tag: "source:b", name: "B", retention: { ...none, daily: 1 } },
      { tag: "source:c", name: "C", retention: { ...none, last: 2 } },
    ];
    for (const tag of ["source:a", "source:b", "source:c", "source:deleted"]) {
      for (const hour of [1, 2, 3]) await snapshotAt(repository, tag, `2026-11-20 0${hour}:00:00`);
    }
    const before = await listSnapshots(repository);
    const newest = (tag: string, count: number) =>
      before.filter((item) => item.tags.includes(tag)).slice(0, count);

    expect(await applyRetention(getDb(), repository, tagged)).toEqual([]);
    const kept = (await listSnapshots(repository)).map((item) => item.id).sort();
    // A source the app does not know keeps every snapshot.
    expect(kept).toEqual(
      [
        ...newest("source:a", 1),
        ...newest("source:b", 1),
        ...newest("source:c", 2),
        ...newest("source:deleted", 3),
      ]
        .map((item) => item.id)
        .sort(),
    );
    expect(await expiredSnapshots(repository, { tags: [], retention: none })).toEqual([]);

    const unreachable = { ...repository, password: "wrong" };
    const problems = await applyRetention(getDb(), unreachable, tagged);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/^Retention of A, B: /);
    expect(problems[1]).toMatch(/^Retention of C: /);
  });

  it("applies the retentions one source after the other while a snapshot has the tags of two", async () => {
    await setUpTarget(await createUser());
    const repository = await openRepository(getDb());
    const times = ["2026-11-19 01:00:00", "2026-11-20 01:00:00", "2026-11-20 02:00:00"];
    for (const time of times) {
      for (const tag of ["source:b,source:self", "source:a"]) await snapshotAt(repository, tag, time);
    }
    const both = await listSnapshots(repository, "source:b");
    const ofA = await listSnapshots(repository, "source:a");
    const none = { last: 0, hourly: 0, daily: 0, weekly: 0, monthly: 0, yearly: 0 };
    const tagged = [
      { tag: "source:a", name: "A", retention: DEFAULT_RETENTION },
      { tag: "source:b", name: "B", retention: { ...none, last: 2 } },
      { tag: "source:self", name: "this app", retention: DEFAULT_RETENTION },
    ];
    expect(await applyRetention(getDb(), repository, tagged)).toEqual([]);
    // B keeps the last two, then the days of this app find nothing more to forget. The other way
    // round (with A, whose retention it is too), the days would take one of those two first.
    const ids = (items: { id: string }[]) => items.map((item) => item.id);
    expect(ids(await listSnapshots(repository, "source:b"))).toEqual(ids(both.slice(0, 2)));
    expect(ids(await listSnapshots(repository, "source:a"))).toEqual(ids([ofA[0]!, ofA[2]!]));
  });
});
