import type * as childProcess from "node:child_process";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { encryptSecret } from "../core/crypto";
import { git, gitEnv, githubOutline, refsVersion, testGithub, type GithubEndpoints } from "./github";
import { outlineStateDir, planParts, stagingDir } from "./outline";
import type { SourceRow } from "./service";

// The real spawn, watched: git's arguments and environment are checked below.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof childProcess>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const TOKEN = "token-token-token";
const SOURCE_ID = "22222222-2222-4222-8222-222222222222";

/** A folder of bare repositories as GitHub would serve them: <owner>/<name>.git and <owner>/<name>.wiki.git. */
let base: string;
let work: string;
let root: string;

const setupEnv = () => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: work,
  LC_ALL: "C",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Ada",
  GIT_AUTHOR_EMAIL: "ada@example.org",
  GIT_COMMITTER_NAME: "Ada",
  GIT_COMMITTER_EMAIL: "ada@example.org",
});

function sh(args: string[], cwd?: string): string {
  return execFileSync("git", args, { cwd, env: setupEnv(), encoding: "utf8" });
}

/** Commits a file in a working copy. */
async function commit(directory: string, file: string, content: string) {
  await writeFile(path.join(directory, file), content);
  sh(["add", file], directory);
  sh(["commit", "-q", "-m", `Change ${file}`], directory);
}

/** A working copy pushed to base/<repository>.git, with what `build` commits. */
async function repository(name: string, build: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(path.join(work, "copy-"));
  sh(["init", "-q", "-b", "main", directory]);
  await build(directory);
  const bare = path.join(base, `${name}.git`);
  sh(["init", "-q", "--bare", bare]);
  sh(["push", "-q", bare, "--all"], directory);
  sh(["push", "-q", bare, "--tags"], directory);
  return directory;
}

/** The refs of a repository or bundle, as `git ls-remote` lists them. */
const refsOf = (remote: string) =>
  sh(["ls-remote", remote])
    .split("\n")
    // A bundle lists no peeled tags (refs/tags/v1^{}).
    .filter((line) => /\trefs\/(heads|tags)\/[^^]+$/.test(line))
    .sort();

const sourceOf = (repositories: string[], organization?: string) =>
  ({
    id: SOURCE_ID,
    config: organization ? { organization, repositories: [] } : { repositories },
    secrets: { token: encryptSecret(TOKEN) },
  }) as unknown as SourceRow;

const endpoints = (extra: Partial<GithubEndpoints> = {}): GithubEndpoints => ({
  git: base,
  api: null,
  ...extra,
});

const outlineOf = (repositories: string[], extra: Partial<GithubEndpoints> = {}) =>
  githubOutline(sourceOf(repositories), {
    signal: new AbortController().signal,
    log: async () => undefined,
    endpoints: endpoints(extra),
  });

let tools: string;

beforeAll(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), "backup-github-"));
  work = path.join(base, "work");
  await mkdir(work, { recursive: true });
  await repository("acme/site", async (directory) => {
    await commit(directory, "README.md", "Site\n");
    sh(["tag", "-a", "v1", "-m", "Release 1"], directory);
    sh(["switch", "-q", "-c", "feature"], directory);
    await commit(directory, "feature.md", "A feature\n");
    sh(["tag", "v0-light"], directory);
    sh(["switch", "-q", "main"], directory);
  });
  await repository("acme/site.wiki", async (directory) => {
    await commit(directory, "Home.md", "Welcome\n");
  });
  tools = await repository("acme/tools", async (directory) => {
    await commit(directory, "tool.sh", "echo hi\n");
  });
  sh(["init", "-q", "--bare", path.join(base, "acme/empty.git")]);
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "backup-github-copy-"));
  vi.mocked(spawn).mockClear();
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("the GitHub source", () => {
  it("lists a bundle per repository, and one per wiki with pages", async () => {
    const listing = await outlineOf(["acme/site", "acme/tools", "acme/empty"]).list(new Map());
    expect(listing.items.map((item) => item.path).sort()).toEqual([
      "acme/site.bundle",
      "acme/site.wiki.bundle",
      "acme/tools.bundle",
    ]);
    for (const item of listing.items) {
      expect(item).toMatchObject({ size: null, modTime: null });
      expect(item.version).toMatch(/^[0-9a-f]{64}$/);
    }
    // A missing wiki is normal; an empty repository is left out without a warning.
    expect(listing.errors).toEqual([]);
    expect(listing.warnings).toEqual([]);
    expect(listing.keep!("acme/site.bundle")).toBe(false);
  });

  it("changes a repository's version only when its refs change", async () => {
    const versions = async () =>
      Object.fromEntries(
        (await outlineOf(["acme/site", "acme/tools"]).list(new Map())).items.map((item) => [
          item.path,
          item.version,
        ]),
      );
    const before = await versions();
    expect(await versions()).toEqual(before);

    await commit(tools, "tool.sh", "echo hello\n");
    sh(["push", "-q", path.join(base, "acme/tools.git"), "main"], tools);
    const pushed = await versions();
    expect(pushed["acme/tools.bundle"]).not.toBe(before["acme/tools.bundle"]);
    expect(pushed["acme/site.bundle"]).toBe(before["acme/site.bundle"]);
    expect(pushed["acme/site.wiki.bundle"]).toBe(before["acme/site.wiki.bundle"]);

    sh(["tag", "v2"], tools);
    sh(["push", "-q", path.join(base, "acme/tools.git"), "--tags"], tools);
    expect((await versions())["acme/tools.bundle"]).not.toBe(pushed["acme/tools.bundle"]);

    // GitHub's merge refs of pull requests change without a change of the repository.
    const refs = ["a1\tHEAD", "a1\trefs/heads/main", "b2\trefs/pull/7/head"];
    expect(refsVersion([...refs, "c3\trefs/pull/7/merge"])).toBe(refsVersion([...refs].reverse()));
    expect(refsVersion([...refs, "d4\trefs/tags/v1"])).not.toBe(refsVersion(refs));
  });

  it("bundles every branch and tag into the copy, which git clone restores", async () => {
    const outline = outlineOf(["acme/site"]);
    const listing = await outline.list(new Map());
    expect(await outline.fetch(listing.items, root)).toEqual([]);

    // Only the requested files are in the copy; the clones are gone.
    expect(await readdir(root, { recursive: true })).toEqual(
      expect.arrayContaining(["acme", "acme/site.bundle", "acme/site.wiki.bundle"]),
    );
    expect(await readdir(root, { recursive: true })).toHaveLength(3);
    expect(await readdir(outlineStateDir(SOURCE_ID)).catch(() => [])).not.toContain("git");

    const bundle = path.join(root, "acme/site.bundle");
    expect(refsOf(bundle)).toEqual(refsOf(path.join(base, "acme/site.git")));
    expect(refsOf(bundle).map((line) => line.split("\t")[1])).toEqual(
      expect.arrayContaining(["refs/heads/main", "refs/heads/feature", "refs/tags/v1", "refs/tags/v0-light"]),
    );
    const restored = path.join(root, "..", `${path.basename(root)}-restored`);
    try {
      sh(["clone", "-q", bundle, restored]);
      sh(["switch", "-q", "feature"], restored);
      expect(await readdir(restored)).toEqual(expect.arrayContaining(["README.md", "feature.md"]));
      expect(sh(["cat-file", "-t", "v1"], restored).trim()).toBe("tag");
    } finally {
      await rm(restored, { recursive: true, force: true });
    }
    expect(refsOf(path.join(root, "acme/site.wiki.bundle"))).toEqual(
      refsOf(path.join(base, "acme/site.wiki.git")),
    );
  });

  it("keeps a repository it cannot list, and fails when it can list none", async () => {
    const listing = await outlineOf(["acme/site", "acme/gone"]).list(new Map());
    expect(listing.items.map((item) => item.path)).toContain("acme/site.bundle");
    expect(listing.errors).toEqual(["acme/gone: not found, or the token may not read it"]);
    expect(listing.warnings).toEqual([
      "1 repository or wiki could not be listed; the snapshot keeps their last backup, if any",
    ]);
    expect(listing.keep!("acme/gone.bundle")).toBe(true);
    expect(listing.keep!("acme/gone.wiki.bundle")).toBe(true);
    // The last snapshot may write the name in another case (an organization's listing writes it as GitHub does).
    expect(listing.keep!("Acme/Gone.bundle")).toBe(true);
    expect(listing.keep!("acme/site.bundle")).toBe(false);

    await expect(outlineOf(["acme/gone", "acme/lost"]).list(new Map())).rejects.toThrow(
      "GitHub refused every repository: acme/gone: not found, or the token may not read it (and 1 more)",
    );
  });

  it("leaves GitHub's merge refs of pull requests out of the bundle, as out of the version", async () => {
    const copy = await repository("acme/pulls", async (directory) => {
      await commit(directory, "README.md", "Pulls\n");
    });
    // A pull request's head, and the merge of it that GitHub computes.
    const bare = path.join(base, "acme/pulls.git");
    sh(["switch", "-q", "-c", "topic"], copy);
    await commit(copy, "topic.md", "A topic\n");
    sh(["push", "-q", bare, "topic:refs/pull/1/head"], copy);
    sh(["switch", "-q", "main"], copy);
    sh(["merge", "-q", "--no-ff", "-m", "Merge", "topic"], copy);
    sh(["push", "-q", bare, "HEAD:refs/pull/1/merge"], copy);
    expect(sh(["ls-remote", bare])).toContain("\trefs/pull/1/merge\n");

    const outline = outlineOf(["acme/pulls"]);
    expect(await outline.fetch((await outline.list(new Map())).items, root)).toEqual([]);
    const refs = sh(["ls-remote", path.join(root, "acme/pulls.bundle")]);
    expect(refs).toContain("\trefs/heads/main\n");
    expect(refs).toContain("\trefs/pull/1/head\n");
    expect(refs).not.toContain("refs/pull/1/merge");
  });

  it("keeps a wiki the last snapshot holds once GitHub no longer finds it", async () => {
    // acme/tools has no wiki: one never backed up is no wiki.
    const never = await outlineOf(["acme/tools"]).list(new Map());
    expect(never.warnings).toEqual([]);
    expect(never.keep!("acme/tools.wiki.bundle")).toBe(false);

    // The copy holds every file of the last snapshot, empty.
    const placeholder = path.join(stagingDir(SOURCE_ID), "acme/tools.wiki.bundle");
    await mkdir(path.dirname(placeholder), { recursive: true });
    await writeFile(placeholder, "");
    try {
      const listing = await outlineOf(["acme/tools"]).list(new Map());
      expect(listing.items.map((item) => item.path)).toEqual(["acme/tools.bundle"]);
      expect(listing.keep!("acme/tools.wiki.bundle")).toBe(true);
      expect(listing.keep!("acme/tools.bundle")).toBe(false);
      expect(listing.errors).toEqual([]);
      expect(listing.warnings).toEqual([
        "acme/tools: the wiki is gone or can no longer be read; the snapshot keeps its last backup",
      ]);

      // The last snapshot may write the name in another case (an organization's listing writes it as GitHub does).
      await rm(stagingDir(SOURCE_ID), { recursive: true, force: true });
      const typed = path.join(stagingDir(SOURCE_ID), "Acme/Tools.wiki.bundle");
      await mkdir(path.dirname(typed), { recursive: true });
      await writeFile(typed, "");
      const other = await outlineOf(["acme/tools"]).list(new Map());
      expect(other.keep!("Acme/Tools.wiki.bundle")).toBe(true);
      expect(other.warnings).toEqual([
        "acme/tools: the wiki is gone or can no longer be read; the snapshot keeps its last backup",
      ]);
    } finally {
      await rm(stagingDir(SOURCE_ID), { recursive: true, force: true });
    }
  });

  it("gives each bundle of unknown size a part of its own", async () => {
    const outline = outlineOf(["acme/site", "acme/tools"]);
    const listing = await outline.list(new Map());
    expect(listing.items.map((item) => item.size)).toEqual([null, null, null]);
    // Even the smallest part the backup plans (1 GB) takes one of them only.
    expect(planParts(listing.items, 1e9, outline).map((part) => part.length)).toEqual([1, 1, 1]);
  });

  it("stops git together with its helpers, which hold its output", async () => {
    // A server that takes the connection and never answers.
    const server = createServer(() => undefined);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const controller = new AbortController();
    try {
      const connected = once(server, "connection") as Promise<[Socket]>;
      const listing = git(
        ["ls-remote", "--", `${url}/acme/site.git`],
        { ...gitEnv(TOKEN, url), GIT_ALLOW_PROTOCOL: "http" },
        controller.signal,
      );
      // git-remote-http, a child of git, holds the connection.
      const [socket] = await connected;
      const hungUp = once(socket, "close");
      controller.abort();
      await expect(listing).rejects.toThrow("Stopped");
      await hungUp;
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }, 10_000);

  it("reports a clone that fails for its file, and leaves nothing in the copy", async () => {
    const outline = outlineOf(["acme/tools"]);
    const listing = await outline.list(new Map());
    const bare = path.join(base, "acme/tools.git");
    await rename(bare, `${bare}.away`);
    try {
      const failures = await outline.fetch(listing.items, root);
      expect(failures).toHaveLength(1);
      expect(failures[0]!.path).toBe("acme/tools.bundle");
      expect(failures[0]!.message).toMatch(/does not exist|not found/);
    } finally {
      await rename(`${bare}.away`, bare);
    }
    expect(await readdir(root, { recursive: true })).toEqual([]);
  });

  it("gives git the token only in its environment, and none of the app's", async () => {
    const outline = outlineOf(["acme/site"]);
    await outline.fetch((await outline.list(new Map())).items, root);
    const calls = vi.mocked(spawn).mock.calls as unknown as [
      string,
      string[],
      { env: Record<string, string> },
    ][];
    expect(calls.length).toBeGreaterThanOrEqual(4);
    const header = `Authorization: Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`;
    for (const [binary, args, options] of calls) {
      expect(binary).toBe("git");
      const text = args.join(" ");
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain(Buffer.from(`x-access-token:${TOKEN}`).toString("base64"));
      expect(options.env).toMatchObject({
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
        GIT_CONFIG_VALUE_0: header,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
      });
      expect(options.env).not.toHaveProperty("ENCRYPTION_KEY");
      expect(options.env).not.toHaveProperty("DATABASE_URL");
      expect(Object.values(options.env).join(" ")).not.toContain(TOKEN);
    }
    expect(calls.map(([, args]) => args[0])).toEqual(expect.arrayContaining(["ls-remote", "clone"]));
  });

  it("takes sizes from GitHub's API, and tests every repository", async () => {
    const requests: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push(String(input));
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
      return String(input).endsWith("/repos/acme/site")
        ? new Response(JSON.stringify({ size: 120 }), { headers: { "content-type": "application/json" } })
        : new Response("{}", { status: 404 });
    }) as typeof fetch;
    const api = { api: "https://api.github.test", fetchImpl };
    const listing = await outlineOf(["acme/site", "acme/tools"], api).list(new Map());
    expect(listing.items.find((item) => item.path === "acme/site.bundle")!.size).toBe(120 * 1024);
    expect(listing.items.find((item) => item.path === "acme/tools.bundle")!.size).toBeNull();
    expect(requests.sort()).toEqual([
      "https://api.github.test/repos/acme/site",
      "https://api.github.test/repos/acme/tools",
    ]);

    const ok = await testGithub(sourceOf(["acme/site", "acme/empty"]), endpoints(api));
    expect(ok).toMatchObject({
      ok: true,
      message: "GitHub answers: 1 repository and 1 wiki to back up. 1 repository is empty.",
      items: 2,
      bytes: 120 * 1024,
    });
    const refused = await testGithub(sourceOf(["acme/site", "acme/gone"]), endpoints());
    expect(refused).toMatchObject({
      ok: false,
      message: "GitHub refused 1 of 2 repositories: acme/gone (not found, or the token may not read it)",
      items: null,
    });
  });

  describe("for an organization", () => {
    /** The organization's listing, 100 a page: these repositories, then as many archived ones as asked. */
    const organizationApi = (repositories: object[], archivedExtra = 0) => {
      const all = [
        ...repositories,
        ...Array.from({ length: archivedExtra }, (_, index) => ({
          full_name: `acme/old-${index}`,
          archived: true,
          size: 1,
        })),
      ];
      const requests: string[] = [];
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        requests.push(`${url.pathname}${url.search}`);
        expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
        if (url.pathname !== "/orgs/acme/repos") return new Response("{}", { status: 404 });
        const page = Number(url.searchParams.get("page"));
        return new Response(JSON.stringify(all.slice((page - 1) * 100, page * 100)), {
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch;
      return { requests, api: { api: "https://api.github.test", fetchImpl } };
    };
    const organizationOutline = (
      organization: string,
      api: Partial<GithubEndpoints>,
      log: (line: string) => Promise<void> = async () => undefined,
    ) =>
      githubOutline(sourceOf([], organization), {
        signal: new AbortController().signal,
        log,
        endpoints: endpoints(api),
      });

    it("backs up every repository that is not archived, page by page, with the sizes the listing says", async () => {
      const { requests, api } = organizationApi(
        [
          { full_name: "acme/site", archived: false, size: 120 },
          { full_name: "acme/tools", archived: false, size: 7 },
          { full_name: "acme/empty", archived: false, size: 0 },
          { full_name: "../escape", archived: false, size: 1 },
        ],
        97,
      );
      const log: string[] = [];
      const listing = await organizationOutline("acme", api, async (line) => void log.push(line)).list(
        new Map(),
      );
      expect(log).toEqual(["Listing 3 active repositories of acme; 97 archived ones are left out"]);
      expect(listing.items.map((item) => [item.path, item.size]).sort()).toEqual([
        ["acme/site.bundle", 120 * 1024],
        ["acme/site.wiki.bundle", null],
        ["acme/tools.bundle", 7 * 1024],
      ]);
      // 101 repositories: two pages, and no question for each one's size.
      expect(requests).toEqual([
        "/orgs/acme/repos?type=all&per_page=100&page=1",
        "/orgs/acme/repos?type=all&per_page=100&page=2",
      ]);

      expect(await testGithub(sourceOf([], "acme"), endpoints(api))).toMatchObject({
        ok: true,
        message:
          "GitHub answers: 2 repositories and 1 wiki to back up. 97 archived repositories are left out; 1 repository is empty.",
        items: 3,
        bytes: 127 * 1024,
      });
    });

    it("keeps a repository of the last backup that the listing no longer shows, unless it is archived", async () => {
      // The copy holds the last snapshot's bundles (empty files).
      const copy = stagingDir(SOURCE_ID);
      await mkdir(path.join(copy, "acme"), { recursive: true });
      for (const file of [
        "acme/site.bundle",
        "acme/private.bundle",
        "acme/private.wiki.bundle",
        "acme/old.bundle",
      ]) {
        await writeFile(path.join(copy, file), "");
      }
      try {
        // A token that waits for the organization's approval sees only public repositories.
        const { api } = organizationApi([
          { full_name: "acme/site", archived: false, size: 1 },
          { full_name: "acme/old", archived: true, size: 1 },
        ]);
        const listing = await organizationOutline("acme", api).list(new Map());
        expect(listing.warnings).toContain(
          "acme/private: GitHub no longer lists it (deleted, moved, or out of the token's reach); the snapshot keeps its last backup",
        );
        expect(listing.keep!("acme/private.bundle")).toBe(true);
        expect(listing.keep!("acme/private.wiki.bundle")).toBe(true);
        expect(listing.keep!("acme/old.bundle")).toBe(false);
        expect((await testGithub(sourceOf([], "acme"), endpoints(api))).message).toBe(
          "GitHub answers: 1 repository and 1 wiki to back up. 1 repository of the last backup is no longer listed for the token (acme/private); runs keep its last backup; 1 archived repository is left out.",
        );
      } finally {
        await rm(copy, { recursive: true, force: true });
      }
    });

    it("fails without saving when GitHub does not list the organization, or it has no active repository", async () => {
      const missing = organizationApi([]);
      expect(await testGithub(sourceOf([], "acme-other"), endpoints(missing.api))).toMatchObject({
        ok: false,
        message: "GitHub has no organization acme-other, or the token may not read it",
      });
      await expect(organizationOutline("acme-other", missing.api).list(new Map())).rejects.toThrow(
        "GitHub has no organization acme-other, or the token may not read it",
      );

      const archived = organizationApi([{ full_name: "acme/site", archived: true, size: 1 }]);
      expect(await testGithub(sourceOf([], "acme"), endpoints(archived.api))).toMatchObject({
        ok: false,
        message: "acme has no active repositories (1 archived)",
      });
      await expect(organizationOutline("acme", archived.api).list(new Map())).rejects.toThrow(
        "acme has no active repositories",
      );
    });
  });
});
