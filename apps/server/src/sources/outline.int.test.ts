import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  backupOutlineDirectory,
  dumpSnapshot,
  expiredSnapshots,
  forgetSnapshots,
  initRepository,
  listSnapshots,
  partialTag,
  runRestic,
  sourceTag,
  type Repository,
} from "../restic/restic";
import {
  backupOutline,
  outlineStateDir,
  stagingDir,
  type FetchFailure,
  type Listing,
  type OutlineItem,
  type OutlineSource,
} from "./outline";
import { skipRules } from "./skip";

/** A source in memory: its files, what it was asked to download, and which downloads fail. */
function fakeSource(files: Record<string, { content: string; time: string }>) {
  const fetched: string[][] = [];
  /** What each listing was told the last snapshot holds. */
  const previous: Map<string, string>[] = [];
  const failing = new Set<string>();
  let extra: Partial<Listing> = {};
  const source: OutlineSource = {
    async list(last) {
      previous.push(new Map(last));
      const items: OutlineItem[] = Object.entries(files).map(([file, { content, time }]) => ({
        path: file,
        version: `${content.length}|${time}`,
        size: content.length,
        modTime: new Date(time),
      }));
      return { items, ...extra };
    },
    async fetch(items, root) {
      fetched.push(items.map((item) => item.path));
      const failures: FetchFailure[] = [];
      for (const item of items) {
        if (failing.has(item.path)) {
          failures.push({ path: item.path, message: "refused by the source" });
          continue;
        }
        const target = path.join(root, item.path);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(`${target}.part`, files[item.path]!.content);
        await rename(`${target}.part`, target);
      }
      return failures;
    },
  };
  return {
    source,
    fetched,
    previous,
    failing,
    setExtra: (value: Partial<Listing>) => {
      extra = value;
    },
  };
}

let repository: Repository;
let directory: string;
let sourceId: string;

async function contentOf(snapshotId: string, file: string) {
  const dump = dumpSnapshot(repository, { snapshotId, path: path.join(stagingDir(sourceId), file) });
  const [content] = await Promise.all([text(dump.stream), dump.done]);
  return content;
}

async function run(source: OutlineSource, partBytes?: number) {
  const log: string[] = [];
  const result = await backupOutline({
    sourceId,
    repository,
    source,
    signal: new AbortController().signal,
    log: async (line) => void log.push(line),
    partBytes,
  });
  return { ...result, log };
}

/** Every file of the copy is empty on disk, with its size. */
async function expectEmptyCopy(files: Record<string, number>) {
  for (const [file, size] of Object.entries(files)) {
    const stats = await lstat(path.join(stagingDir(sourceId), file));
    expect({ file, size: stats.size, blocks: stats.blocks }).toEqual({ file, size, blocks: 0 });
  }
}

describe("backups through an outline, with the real restic", () => {
  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "backup-outline-"));
    repository = {
      url: path.join(directory, "repository"),
      accessKeyId: "",
      secretAccessKey: "",
      region: "",
      password: "outline-test",
    };
    await initRepository(repository);
    sourceId = randomUUID();
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
    await rm(stagingDir(sourceId), { recursive: true, force: true });
    await rm(outlineStateDir(sourceId), { recursive: true, force: true });
  });

  it("reuses and retains snapshots by source across a change of backup host", async () => {
    const tag = sourceTag(sourceId);
    const root = stagingDir(sourceId);
    const file = path.join(root, "note.txt");
    await mkdir(root, { recursive: true });
    const time = new Date("2026-11-01T10:00:00Z");
    await writeFile(file, "saved");
    await utimes(file, time, time);
    const old = await runRestic(repository, ["backup", "--host", "backup", "--tag", tag, root]);
    expect(old.code).toBe(0);
    const [parent] = await listSnapshots(repository, tag);

    // An unchanged outline file carries only size and mtime. The contents must
    // come from the old host's snapshot, even after retention forgets it.
    await writeFile(file, Buffer.alloc(5));
    await utimes(file, time, time);
    const next = await backupOutlineDirectory(repository, {
      tag,
      directory: root,
      parent: parent!.id,
      onRead: () => undefined,
    });
    const removed = await expiredSnapshots(repository, {
      tags: [tag],
      retention: { last: 1, hourly: 0, daily: 0, weekly: 0, monthly: 0, yearly: 0 },
    });
    expect(removed).toEqual([parent!.id]);
    await forgetSnapshots(repository, removed);
    expect(await contentOf(next.snapshotId, "note.txt")).toBe("saved");
  });

  it("downloads only what is new or changed, and keeps the copy empty", async () => {
    const files: Record<string, { content: string; time: string }> = {
      "a.txt": { content: "first file", time: "2026-11-01T10:00:00.123Z" },
      "folder/b.txt": { content: "second", time: "2026-11-01T11:00:00Z" },
    };
    const fake = fakeSource(files);
    const first = await run(fake.source);
    expect(fake.fetched).toEqual([["a.txt", "folder/b.txt"]]);
    expect(await contentOf(first.snapshotId, "a.txt")).toBe("first file");
    await expectEmptyCopy({ "a.txt": 10, "folder/b.txt": 6 });

    // Nothing changed: nothing is downloaded, and the snapshot takes the files from the last one.
    const second = await run(fake.source);
    expect(fake.previous[0]).toEqual(new Map());
    expect(fake.previous[1]).toEqual(
      new Map([
        ["a.txt", "10|2026-11-01T10:00:00.123Z"],
        ["folder/b.txt", "6|2026-11-01T11:00:00Z"],
      ]),
    );
    expect(fake.fetched).toHaveLength(1);
    expect(await contentOf(second.snapshotId, "a.txt")).toBe("first file");
    expect(await contentOf(second.snapshotId, "folder/b.txt")).toBe("second");

    files["folder/b.txt"] = { content: "second, changed", time: "2026-11-02T09:00:00Z" };
    files["c.txt"] = { content: "new", time: "2026-11-02T09:30:00Z" };
    delete files["a.txt"];
    const third = await run(fake.source);
    expect(fake.fetched[1]).toEqual(["c.txt", "folder/b.txt"]);
    expect(await contentOf(third.snapshotId, "folder/b.txt")).toBe("second, changed");
    expect(await contentOf(third.snapshotId, "c.txt")).toBe("new");
    await expect(contentOf(third.snapshotId, "a.txt")).rejects.toThrow();
    await expect(lstat(path.join(stagingDir(sourceId), "a.txt"))).rejects.toThrow();
    await expectEmptyCopy({ "c.txt": 3, "folder/b.txt": 15 });
    const snapshots = await listSnapshots(repository, sourceTag(sourceId));
    expect(snapshots).toHaveLength(3);
    expect(snapshots[0]!.files).toBe(2);
  });

  it("saves a change of the same size within the same second", async () => {
    const files = { "a.txt": { content: "version 1", time: "2026-11-01T10:00:00.123Z" } };
    const fake = fakeSource(files);
    await run(fake.source);
    files["a.txt"] = { content: "version 2", time: "2026-11-01T10:00:00.789Z" };
    const second = await run(fake.source);
    expect(fake.fetched).toEqual([["a.txt"], ["a.txt"]]);
    expect(await contentOf(second.snapshotId, "a.txt")).toBe("version 2");
    // The next run finds the file as the manifest says: nothing to download.
    const third = await run(fake.source);
    expect(fake.fetched).toHaveLength(2);
    expect(await contentOf(third.snapshotId, "a.txt")).toBe("version 2");
  });

  it("keeps the last snapshot's files in the manifest when a run stops before saving a part", async () => {
    const files: Record<string, { content: string; time: string }> = {
      "a.txt": { content: "version 1", time: "2026-11-01T10:00:00.123Z" },
    };
    const fake = fakeSource(files);
    await run(fake.source);
    // a.txt is deleted; the run stops right before it saves its first part.
    delete files["a.txt"];
    files["1.txt"] = { content: "0123456789", time: "2026-11-02T10:00:00Z" };
    files["2.txt"] = { content: "abcdefghij", time: "2026-11-02T10:00:00Z" };
    const stop = new AbortController();
    await expect(
      backupOutline({
        sourceId,
        repository,
        source: fake.source,
        signal: stop.signal,
        log: async (line) => {
          if (line === "Saving part 1 of 2") stop.abort();
        },
        partBytes: 10,
      }),
    ).rejects.toThrow();
    // a.txt comes back with other content of its size, within the same second.
    files["a.txt"] = { content: "version 2", time: "2026-11-01T10:00:00.456Z" };
    const third = await run(fake.source);
    expect(await contentOf(third.snapshotId, "a.txt")).toBe("version 2");
  });

  it.skipIf(process.getuid?.() === 0)(
    "leaves a file restic cannot read out of the manifest, and downloads it again",
    async () => {
      const fake = fakeSource({
        "a.txt": { content: "a", time: "2026-11-01T10:00:00Z" },
        "b.txt": { content: "b", time: "2026-11-01T10:00:00Z" },
      });
      const fetch = fake.source.fetch.bind(fake.source);
      let calls = 0;
      fake.source.fetch = async (items, root) => {
        const failures = await fetch(items, root);
        // Written, but not readable: restic reports it on stderr.
        if ((calls += 1) === 1) await chmod(path.join(root, "b.txt"), 0o200);
        return failures;
      };
      const first = await run(fake.source);
      expect(first.warnings).toContain("Some files of the local copy could not be read");
      expect(first.errors.join(" ")).toMatch(/b\.txt: .*permission denied/);
      await expect(contentOf(first.snapshotId, "b.txt")).rejects.toThrow();

      const second = await run(fake.source);
      expect(fake.fetched.at(-1)).toEqual(["b.txt"]);
      expect(await contentOf(second.snapshotId, "b.txt")).toBe("b");
    },
  );

  it("downloads a large source in parts, with snapshots in between that it forgets", async () => {
    const fake = fakeSource({
      "1.txt": { content: "0123456789", time: "2026-11-01T10:00:00Z" },
      "2.txt": { content: "abcdefghij", time: "2026-11-01T10:00:00Z" },
      "3.txt": { content: "ABCDEFGHIJ", time: "2026-11-01T10:00:00Z" },
    });
    const result = await run(fake.source, 10);
    expect(fake.fetched).toEqual([["1.txt"], ["2.txt"], ["3.txt"]]);
    expect(result.log).toContain("Saving part 2 of 3");
    expect(await listSnapshots(repository, partialTag(sourceId))).toEqual([]);
    expect(await listSnapshots(repository, sourceTag(sourceId))).toHaveLength(1);
    expect(await contentOf(result.snapshotId, "1.txt")).toBe("0123456789");
    expect(await contentOf(result.snapshotId, "3.txt")).toBe("ABCDEFGHIJ");
    await expectEmptyCopy({ "1.txt": 10, "2.txt": 10, "3.txt": 10 });
  });

  it("forgets the parts an earlier run left behind, also without its manifest", async () => {
    const files = { "a.txt": { content: "version 1", time: "2026-11-01T10:00:00Z" } };
    const fake = fakeSource(files);
    await run(fake.source);
    const manifest = path.join(outlineStateDir(sourceId), "manifest.ndjson");
    const partials = async () => JSON.parse((await readFile(manifest, "utf8")).split("\n")[0]!).partials;
    expect(await partials()).toBe(false);

    const leavePart = () =>
      backupOutlineDirectory(repository, {
        tag: partialTag(sourceId),
        directory: stagingDir(sourceId),
        parent: null,
        onRead: () => undefined,
      });
    // A run that stopped after saving a part leaves its snapshot, and the mark in the manifest.
    await leavePart();
    const [header, ...lines] = (await readFile(manifest, "utf8")).split("\n");
    await writeFile(
      manifest,
      [JSON.stringify({ ...JSON.parse(header!), partials: true }), ...lines].join("\n"),
    );
    await run(fake.source);
    expect(await listSnapshots(repository, partialTag(sourceId))).toEqual([]);
    expect(await partials()).toBe(false);

    // One the bucket did not list while a run forgot its parts: the manifest knows of none.
    await leavePart();
    expect(await partials()).toBe(false);
    await run(fake.source);
    expect(await listSnapshots(repository, partialTag(sourceId))).toEqual([]);

    // Without a manifest, nothing says whether there are any.
    await leavePart();
    await rm(outlineStateDir(sourceId), { recursive: true });
    await rm(stagingDir(sourceId), { recursive: true });
    await run(fake.source);
    expect(await listSnapshots(repository, partialTag(sourceId))).toEqual([]);
    expect(await listSnapshots(repository, sourceTag(sourceId))).toHaveLength(4);
  });

  it("downloads everything again after a first backup that restic failed", async () => {
    const files = { "a.txt": { content: "version 1", time: "2026-11-01T10:00:00Z" } };
    const fake = fakeSource(files);
    const working = repository;
    repository = { ...working, password: "wrong" };
    await expect(run(fake.source)).rejects.toThrow();
    repository = working;
    // Changed since, with the same size and time: what the failed run left must not pass for it.
    files["a.txt"] = { content: "version 2", time: "2026-11-01T10:00:00Z" };
    const result = await run(fake.source);
    expect(await contentOf(result.snapshotId, "a.txt")).toBe("version 2");
  });

  it("downloads everything again after a first backup that stopped right after its download", async () => {
    // No time in the source, and the same size: only the manifest tells the old content apart.
    let content = "old";
    const stop = new AbortController();
    const source: OutlineSource = {
      list: async () => ({
        items: [{ path: "a.txt", version: content, size: content.length, modTime: null }],
      }),
      async fetch(_items, root) {
        await writeFile(path.join(root, "a.txt"), content);
        stop.abort();
        return [];
      },
    };
    await expect(
      backupOutline({ sourceId, repository, source, signal: stop.signal, log: async () => undefined }),
    ).rejects.toThrow();
    content = "new";
    const result = await run(source);
    expect(await contentOf(result.snapshotId, "a.txt")).toBe("new");
  });

  it("keeps a file's earlier version when its download fails, and leaves out a new one", async () => {
    const files = { "a.txt": { content: "version 1", time: "2026-11-01T10:00:00Z" } };
    const fake = fakeSource(files);
    await run(fake.source);
    files["a.txt"] = { content: "version 2!", time: "2026-11-02T10:00:00Z" };
    Object.assign(files, { "b.txt": { content: "new", time: "2026-11-02T10:00:00Z" } });
    fake.failing.add("a.txt");
    fake.failing.add("b.txt");
    const second = await run(fake.source);
    expect(second.warnings.join(" ")).toMatch(/2 file\(s\) could not be downloaded/);
    expect(second.errors).toContain("a.txt: refused by the source");
    expect(await contentOf(second.snapshotId, "a.txt")).toBe("version 1");
    await expect(contentOf(second.snapshotId, "b.txt")).rejects.toThrow();

    fake.failing.clear();
    const third = await run(fake.source);
    expect(third.warnings).toEqual([]);
    expect(await contentOf(third.snapshotId, "a.txt")).toBe("version 2!");
  });

  it("fails when not one file could be saved", async () => {
    const time = "2026-11-01T10:00:00Z";
    const fake = fakeSource({ "a.txt": { content: "one", time }, "b.txt": { content: "two", time } });
    fake.failing.add("a.txt");
    fake.failing.add("b.txt");
    await expect(run(fake.source)).rejects.toThrow("None of 2 file(s) could be downloaded");

    fake.failing.clear();
    const next = await run(fake.source);
    expect(next.warnings).toEqual([]);
    expect(await contentOf(next.snapshotId, "a.txt")).toBe("one");
  });

  it("fails and removes the snapshot when restic would read a file without content", async () => {
    // A snapshot of the copy without a.txt, posing as the copy's parent below.
    await mkdir(stagingDir(sourceId), { recursive: true });
    const empty = await backupOutlineDirectory(repository, {
      tag: sourceTag(sourceId),
      directory: stagingDir(sourceId),
      parent: null,
      onRead: () => undefined,
    });
    const fake = fakeSource({ "a.txt": { content: "precious", time: "2026-11-01T10:00:00Z" } });
    await run(fake.source);
    const manifest = path.join(outlineStateDir(sourceId), "manifest.ndjson");
    const [header, ...lines] = (await readFile(manifest, "utf8")).split("\n");
    await writeFile(
      manifest,
      [JSON.stringify({ ...JSON.parse(header!), parent: empty.snapshotId }), ...lines].join("\n"),
    );

    await expect(run(fake.source)).rejects.toThrow(
      /restic read 1 file\(s\) of the local copy that hold no content/,
    );
    expect(await listSnapshots(repository, sourceTag(sourceId))).toHaveLength(2);

    // The next run starts again and downloads everything; no snapshot of the failed run is left.
    const third = await run(fake.source);
    expect(fake.fetched.at(-1)).toEqual(["a.txt"]);
    expect(await contentOf(third.snapshotId, "a.txt")).toBe("precious");
    expect(await listSnapshots(repository, partialTag(sourceId))).toEqual([]);
    expect(await listSnapshots(repository, sourceTag(sourceId))).toHaveLength(3);
  });

  it("takes over a full copy from before outlines without downloading it again", async () => {
    const root = stagingDir(sourceId);
    await mkdir(path.join(root, "folder"), { recursive: true });
    await writeFile(path.join(root, "folder/a.txt"), "already here");
    await utimes(path.join(root, "folder/a.txt"), 1_762_000_000.5, 1_762_000_000.5);
    await writeFile(path.join(root, "left over.txt"), "deleted in the source");
    const fake = fakeSource({
      "folder/a.txt": { content: "already here", time: new Date(1_762_000_000_500).toISOString() },
    });
    const result = await run(fake.source);
    expect(fake.fetched).toEqual([]);
    expect(await contentOf(result.snapshotId, "folder/a.txt")).toBe("already here");
    await expect(lstat(path.join(root, "left over.txt"))).rejects.toThrow();
    await expectEmptyCopy({ "folder/a.txt": 12 });
  });

  it("keeps the files of a failed listing when it takes over a copy from before outlines", async () => {
    const root = stagingDir(sourceId);
    await mkdir(path.join(root, "people/7"), { recursive: true });
    await writeFile(path.join(root, "people/7/contract.pdf"), "contract");
    const fake = fakeSource({ "a.txt": { content: "a", time: "2026-11-01T10:00:00Z" } });
    fake.setExtra({ keep: (file) => file.startsWith("people/7/") });
    const result = await run(fake.source);
    expect(await contentOf(result.snapshotId, "people/7/contract.pdf")).toBe("contract");
    await expectEmptyCopy({ "people/7/contract.pdf": 8 });
    const second = await run(fake.source);
    expect(await contentOf(second.snapshotId, "people/7/contract.pdf")).toBe("contract");
  });

  it.each(["stopped during its download", "failed right after its download"])(
    "takes over a copy from before outlines again when a run %s",
    async (how) => {
      const root = stagingDir(sourceId);
      await mkdir(path.join(root, "people/7"), { recursive: true });
      await writeFile(path.join(root, "people/7/contract.pdf"), "contract");
      const fake = fakeSource({ "a.txt": { content: "a", time: "2026-11-01T10:00:00Z" } });
      fake.setExtra({ keep: (file) => file.startsWith("people/7/") });
      const stop = new AbortController();
      const broken: OutlineSource = {
        ...fake.source,
        async fetch(items, directory) {
          const failures = await fake.source.fetch(items, directory);
          if (how.startsWith("stopped")) stop.abort();
          // The run reads the time once more when it takes the downloaded file.
          else
            Object.defineProperty(items[0], "modTime", {
              get: () => {
                throw new Error("broken");
              },
            });
          return failures;
        },
      };
      await expect(
        backupOutline({
          sourceId,
          repository,
          source: broken,
          signal: stop.signal,
          log: async () => undefined,
        }),
      ).rejects.toThrow(how.startsWith("stopped") ? "aborted" : "broken");
      // The folder's listing fails again: its file is only in the copy.
      const result = await run(fake.source);
      expect(await contentOf(result.snapshotId, "people/7/contract.pdf")).toBe("contract");
      expect(await contentOf(result.snapshotId, "a.txt")).toBe("a");
    },
  );

  it("downloads everything again when the last snapshot is gone", async () => {
    const fake = fakeSource({ "a.txt": { content: "content", time: "2026-11-01T10:00:00Z" } });
    const first = await run(fake.source);
    await forgetSnapshots(repository, [first.snapshotId]);
    const second = await run(fake.source);
    expect(second.log[0]).toMatch(/^The last snapshot is no longer in the repository/);
    expect(fake.fetched).toEqual([["a.txt"], ["a.txt"]]);
    expect(await contentOf(second.snapshotId, "a.txt")).toBe("content");
  });

  it("keeps the files of a folder whose listing failed", async () => {
    const files: Record<string, { content: string; time: string }> = {
      "a.txt": { content: "a", time: "2026-11-01T10:00:00Z" },
      "people/7/contract.pdf": { content: "contract", time: "2026-11-01T10:00:00Z" },
    };
    const fake = fakeSource(files);
    await run(fake.source);
    delete files["people/7/contract.pdf"];
    fake.setExtra({ keep: (file) => file.startsWith("people/7/") });
    const second = await run(fake.source);
    expect(await contentOf(second.snapshotId, "people/7/contract.pdf")).toBe("contract");
    fake.setExtra({});
    const third = await run(fake.source);
    await expect(contentOf(third.snapshotId, "people/7/contract.pdf")).rejects.toThrow();
  });

  it("leaves out what the settings skip, also files of a failed listing, and their folders", async () => {
    const files: Record<string, { content: string; time: string }> = {
      "a.txt": { content: "a", time: "2026-11-01T10:00:00Z" },
      "clips/party.MOV": { content: "video", time: "2026-11-01T10:00:00Z" },
      "big.bin": { content: "0123456789", time: "2026-11-01T10:00:00Z" },
      "Team/Raw footage/take 1.txt": { content: "take", time: "2026-11-01T10:00:00Z" },
    };
    const fake = fakeSource(files);
    const first = await run(fake.source);
    expect(await contentOf(first.snapshotId, "clips/party.MOV")).toBe("video");
    expect(await contentOf(first.snapshotId, "Team/Raw footage/take 1.txt")).toBe("take");

    // The folder's listing fails now: without the settings, its files would stay.
    delete files["Team/Raw footage/take 1.txt"];
    fake.setExtra({
      keep: (file) => file.startsWith("Team/Raw footage/"),
      directories: ["Team/Raw footage/empty", "clips"],
    });
    fake.source.skip = skipRules({ videos: true, folders: ["raw footage"], largerThan: 5 });
    files["clips/new.mp4"] = { content: "new video", time: "2026-11-02T10:00:00Z" };
    const second = await run(fake.source);
    // Nothing new to download: the new video is skipped too.
    expect(fake.fetched).toEqual([["Team/Raw footage/take 1.txt", "a.txt", "big.bin", "clips/party.MOV"]]);
    expect(second.log).toContain("Skipped 3 file(s), 24 B, as the source's settings say");
    expect(await contentOf(second.snapshotId, "a.txt")).toBe("a");
    for (const file of ["clips/party.MOV", "clips/new.mp4", "big.bin", "Team/Raw footage/take 1.txt"]) {
      await expect(contentOf(second.snapshotId, file)).rejects.toThrow();
      await expect(lstat(path.join(stagingDir(sourceId), file))).rejects.toThrow();
    }
    await expect(lstat(path.join(stagingDir(sourceId), "Team/Raw footage"))).rejects.toThrow();
    expect((await lstat(path.join(stagingDir(sourceId), "clips"))).isDirectory()).toBe(true);
  });

  it("names no size for skipped files of unknown size", async () => {
    const fake = fakeSource({
      "a.txt": { content: "a", time: "2026-11-01T10:00:00Z" },
      "files/clip.mp4": { content: "video", time: "2026-11-01T10:00:00Z" },
    });
    const list = fake.source.list.bind(fake.source);
    // As Notion lists its files: without a size.
    fake.source.list = async (last) => {
      const listing = await list(last);
      return { ...listing, items: listing.items.map((item) => ({ ...item, size: null })) };
    };
    fake.source.skip = skipRules({ videos: true });
    const result = await run(fake.source);
    expect(result.log).toContain("Skipped 1 file(s), as the source's settings say");
    expect(fake.fetched).toEqual([["a.txt"]]);
  });
});
