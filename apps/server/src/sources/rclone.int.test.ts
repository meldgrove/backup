import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { copyListed, listRemote, type ListedEntry } from "./rclone";

let directory: string;

describe("rclone, with the real program", () => {
  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "backup-rclone-"));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it("lists and downloads names with control characters under their local names", async () => {
    const source = path.join(directory, "source");
    const destination = path.join(directory, "copy");
    await mkdir(source);
    await mkdir(destination);
    const names = ["minutes\nmay.txt", "tab\there", "picture ␊.txt", "plain.txt"];
    for (const name of names) await writeFile(path.join(source, name), name);
    const remote = { env: {}, path: source };
    const signal = new AbortController().signal;

    const listed: ListedEntry[] = [];
    await listRemote(remote, { what: "The folder", signal, onEntry: (entry) => listed.push(entry) });
    expect(listed.map((entry) => entry.path).sort()).toEqual([...names].sort());

    const { errors } = await copyListed(remote, {
      paths: names,
      destination,
      listFile: path.join(directory, "download.txt"),
      what: "The download",
      signal,
    });
    expect(errors).toEqual([]);
    expect((await readdir(destination)).sort()).toEqual([...names].sort());
    expect(await readFile(path.join(destination, "minutes\nmay.txt"), "utf8")).toBe("minutes\nmay.txt");
  });
});
