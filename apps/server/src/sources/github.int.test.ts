import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encryptSecret } from "../core/crypto";
import { dumpSnapshot, initRepository, type Repository } from "../restic/restic";
import { githubOutline, type GithubEndpoints } from "./github";
import { backupOutline, outlineStateDir, stagingDir } from "./outline";
import type { SourceRow } from "./service";

/*
 * A GitHub source through the outline, with the real git and restic: local
 * bare repositories stand in for GitHub, a local folder for the bucket.
 */

let directory: string;
let base: string;
let repository: Repository;
let sourceId: string;

const env = () => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: directory,
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Ada",
  GIT_AUTHOR_EMAIL: "ada@example.org",
  GIT_COMMITTER_NAME: "Ada",
  GIT_COMMITTER_EMAIL: "ada@example.org",
});
const sh = (args: string[], cwd?: string) => execFileSync("git", args, { cwd, env: env(), encoding: "utf8" });

/** A working copy with one commit, pushed to base/<name>.git. */
async function publish(name: string, file: string) {
  const copy = path.join(directory, "copies", name);
  sh(["init", "-q", "-b", "main", copy]);
  await writeFile(path.join(copy, file), `${name}\n`);
  sh(["add", file], copy);
  sh(["commit", "-q", "-m", "First"], copy);
  sh(["init", "-q", "--bare", path.join(base, `${name}.git`)]);
  sh(["push", "-q", path.join(base, `${name}.git`), "main"], copy);
  return copy;
}

type Setup = { config: object; endpoints: GithubEndpoints };
const repositories = (): Setup => ({
  config: { repositories: ["acme/site", "acme/tools"] },
  endpoints: { git: base, api: null },
});

const outline = (log: string[], setup: Setup) =>
  githubOutline(
    {
      id: sourceId,
      config: setup.config,
      secrets: { token: encryptSecret("token-token-token") },
    } as unknown as SourceRow,
    {
      signal: new AbortController().signal,
      log: async (line) => void log.push(line),
      endpoints: setup.endpoints,
    },
  );

async function run(setup = repositories()) {
  const log: string[] = [];
  const result = await backupOutline({
    sourceId,
    repository,
    source: outline(log, setup),
    signal: new AbortController().signal,
    log: async (line) => void log.push(line),
  });
  return { ...result, log };
}

/** The refs of a bundle in a snapshot. */
async function bundleRefs(snapshotId: string, file: string) {
  const dump = dumpSnapshot(repository, { snapshotId, path: path.join(stagingDir(sourceId), file) });
  const target = path.join(directory, `${randomUUID()}.bundle`);
  const chunks: Buffer[] = [];
  for await (const chunk of dump.stream) chunks.push(chunk as Buffer);
  await dump.done;
  await writeFile(target, Buffer.concat(chunks));
  return sh(["ls-remote", target]).trim().split("\n").sort();
}

describe("GitHub backups through an outline, with the real git and restic", () => {
  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "backup-github-int-"));
    base = path.join(directory, "github");
    await mkdir(path.join(base, "acme"), { recursive: true });
    repository = {
      url: path.join(directory, "repository"),
      accessKeyId: "",
      secretAccessKey: "",
      region: "",
      password: "github-test",
    };
    await initRepository(repository);
    sourceId = randomUUID();
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
    await rm(stagingDir(sourceId), { recursive: true, force: true });
    await rm(outlineStateDir(sourceId), { recursive: true, force: true });
  });

  it("bundles only the repositories whose refs changed, and keeps the copy empty", async () => {
    await publish("acme/site", "index.html");
    await publish("acme/site.wiki", "Home.md");
    const tools = await publish("acme/tools", "tool.sh");

    const first = await run();
    // Without GitHub's sizes, each bundle is a part of its own.
    expect(first.log).toContain("Downloading 3 file(s) in 3 parts, a snapshot after each");
    expect(await bundleRefs(first.snapshotId, "acme/tools.bundle")).toEqual(
      sh(["ls-remote", path.join(base, "acme/tools.git")])
        .trim()
        .split("\n")
        .sort(),
    );
    // Between runs, the copy holds no content.
    expect((await lstat(path.join(stagingDir(sourceId), "acme/site.bundle"))).blocks).toBe(0);

    const second = await run();
    expect(second.log.some((line) => line.startsWith("Downloading"))).toBe(false);

    sh(["switch", "-q", "-c", "next"], tools);
    sh(["push", "-q", path.join(base, "acme/tools.git"), "next"], tools);
    const third = await run();
    expect(third.log).toContain("Downloading 1 new or changed file(s)");
    expect((await bundleRefs(third.snapshotId, "acme/tools.bundle")).join("\n")).toContain("refs/heads/next");
    expect(await bundleRefs(third.snapshotId, "acme/site.wiki.bundle")).toEqual(
      await bundleRefs(first.snapshotId, "acme/site.wiki.bundle"),
    );
  }, 120_000);

  it("backs up an organization's repositories that are not archived, and drops one once it is", async () => {
    await publish("acme/site", "index.html");
    await publish("acme/tools", "tool.sh");
    await publish("acme/old", "old.txt");
    await publish("acme/docs", "docs.md");
    const archived = new Set(["acme/old"]);
    const hidden = new Set<string>();
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      expect(url.pathname).toBe("/orgs/acme/repos");
      const page = ["acme/site", "acme/tools", "acme/old", "acme/docs"]
        .filter((name) => !hidden.has(name))
        .map((name) => ({ full_name: name, archived: archived.has(name), size: 1 }));
      return Response.json(url.searchParams.get("page") === "1" ? page : []);
    }) as typeof fetch;
    const organization = (): Setup => ({
      config: { organization: "acme", repositories: [] },
      endpoints: { git: base, api: "https://api.github.test", fetchImpl },
    });
    const copy = (file: string) =>
      lstat(path.join(stagingDir(sourceId), file)).then(
        () => true,
        () => false,
      );

    const first = await run(organization());
    expect(first.log).toContain("Listing 3 active repositories of acme; 1 archived one is left out");
    expect(await bundleRefs(first.snapshotId, "acme/site.bundle")).toEqual(
      sh(["ls-remote", path.join(base, "acme/site.git")])
        .trim()
        .split("\n")
        .sort(),
    );
    expect([
      await copy("acme/site.bundle"),
      await copy("acme/tools.bundle"),
      await copy("acme/old.bundle"),
    ]).toEqual([true, true, false]);

    archived.add("acme/tools");
    const second = await run(organization());
    expect(second.log).toContain("Listing 2 active repositories of acme; 2 archived ones are left out");
    // The copy is the snapshot's outline: the archived repository left it.
    expect(await copy("acme/tools.bundle")).toBe(false);
    expect(await bundleRefs(second.snapshotId, "acme/site.bundle")).toEqual(
      await bundleRefs(first.snapshotId, "acme/site.bundle"),
    );
    await expect(bundleRefs(second.snapshotId, "acme/tools.bundle")).rejects.toThrow();

    // Out of the token's reach (or deleted) without being archived: it keeps its last backup.
    hidden.add("acme/site");
    const third = await run(organization());
    expect(third.warnings).toContain(
      "acme/site: GitHub no longer lists it (deleted, moved, or out of the token's reach); the snapshot keeps its last backup",
    );
    expect(await bundleRefs(third.snapshotId, "acme/site.bundle")).toEqual(
      await bundleRefs(first.snapshotId, "acme/site.bundle"),
    );
  }, 120_000);
});
