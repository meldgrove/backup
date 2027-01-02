import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  backupOutline,
  folderName,
  isSafePath,
  isWithin,
  planParts,
  previousVersions,
  removeOutline,
  stagingDir,
  type OutlineItem,
} from "./outline";

const item = (path: string, size: number | null, content?: string): OutlineItem => ({
  path,
  version: "1",
  size,
  modTime: null,
  ...(content === undefined ? {} : { content }),
});

describe("the outline", () => {
  it("makes folder names safe", () => {
    expect(folderName("  ../a:b*c?  ")).toBe("a b c");
    expect(folderName("\u0000x")).toBe("x");
    expect(folderName("a".repeat(150))).toBe("a".repeat(100));
    expect(Buffer.byteLength(folderName("日本".repeat(60)))).toBeLessThanOrEqual(200);
    expect(folderName(`${"x".repeat(99)}\u{1F4C4}`)).toBe("x".repeat(99));
  });

  it("takes only paths that stay inside the copy", () => {
    expect(isSafePath("a/b c/d.pdf")).toBe(true);
    expect(isSafePath("a/../b")).toBe(false);
    expect(isSafePath("../b")).toBe(false);
    expect(isSafePath("/etc/passwd")).toBe(false);
    expect(isSafePath("a//b")).toBe(false);
    expect(isSafePath("a/./b")).toBe(false);
    expect(isSafePath("")).toBe(false);
    expect(isSafePath(`a/${"x".repeat(256)}`)).toBe(false);
  });

  it("knows the files at or below a path", () => {
    const paths = new Set(["a/b", "c.txt"]);
    expect(["a/b", "a/b/c/d.txt", "c.txt"].map((file) => isWithin(file, paths))).toEqual([true, true, true]);
    expect(["a", "a/bc", "b", "x/c.txt", "c.txt2"].some((file) => isWithin(file, paths))).toBe(false);
  });

  it("hands the source each file of the last snapshot with its version", () => {
    const entries = new Map([
      ["a.json", { version: "v1", size: 2, mtime: 1 }],
      ["b/c.pdf", { version: "v2", size: 9, mtime: 2 }],
    ]);
    expect([...previousVersions({ entries })]).toEqual([
      ["a.json", "v1"],
      ["b/c.pdf", "v2"],
    ]);
  });

  it("splits downloads into parts by size; a larger file is a part of its own", () => {
    const parts = planParts(
      [item("c", 40), item("a", 60), item("b", 50), item("big", 500), item("d", null), item("e", 1, "{}")],
      100,
      { unknownSize: 30 },
    );
    expect(parts.map((part) => part.map((entry) => entry.path))).toEqual([
      ["a"],
      ["b"],
      ["big"],
      ["c", "d", "e"],
    ]);
    expect(planParts([], 100)).toEqual([]);
  });

  it("names no path in the error when a file with content cannot be written into the copy", async () => {
    const sourceId = randomUUID();
    // A file holds the name of the folder the next file needs.
    const items = [item("ada@example.org", 1, "x"), item("ada@example.org/labels.json", 2, "{}")];
    try {
      const run = backupOutline({
        sourceId,
        repository: {
          url: "s3:http://localhost/none",
          accessKeyId: "",
          secretAccessKey: "",
          region: "",
          password: "",
        },
        source: { list: async () => ({ items }), fetch: async () => [] },
        signal: new AbortController().signal,
        log: async () => undefined,
      });
      const error = await run.then(
        () => null,
        (reason: unknown) => reason as Error,
      );
      expect(error?.message).toMatch(/^Could not write a file into the copy \((EEXIST|ENOTDIR)\)$/);
      expect(error?.message).not.toContain(stagingDir(sourceId));
      expect(error?.message).not.toContain("example.org");
    } finally {
      await removeOutline(sourceId);
    }
  });

  it("keeps the listing's order in parts when the source asks to", () => {
    const parts = planParts([item("b/1", 40), item("a/1", 40), item("b/2", 40), item("a/2", 40)], 100, {
      keepOrder: true,
    });
    expect(parts.map((part) => part.map((entry) => entry.path))).toEqual([
      ["b/1", "a/1"],
      ["b/2", "a/2"],
    ]);
  });
});
