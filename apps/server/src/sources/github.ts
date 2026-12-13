import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { GITHUB_REPOSITORY, type GithubConfig, type SourceTest } from "@backups/shared/api/sources";
import { config } from "../config";
import { redact } from "../restic/restic";
import {
  freeBytes,
  outlineStateDir,
  stagingDir,
  type FetchFailure,
  type OutlineItem,
  type OutlineSource,
} from "./outline";
import { sourceSecret, type SourceRow } from "./service";

/*
 * GitHub repositories and their wikis, through git: the ones the source names,
 * or every repository of an organization that is not archived (the REST API
 * lists them at each run and Test). Each repository becomes
 * one file in the copy, `<owner>/<name>.bundle` (and `<owner>/<name>.wiki.bundle`
 * for a wiki with pages): a git bundle of every ref (branches, tags, pull
 * requests; not their merge refs), which `git clone` restores. Listing asks
 * `git ls-remote` for the refs; a repository's version is the hash of its
 * refs, so the backup (outline.ts) clones only the repositories whose refs
 * changed: a mirror clone under the source's state folder, bundled into the
 * copy, then removed.
 *
 * The token reaches git only in its environment, as an HTTP header for
 * github.com (GIT_CONFIG_*), never in its arguments or in a URL; git gets no
 * other config and none of the app's environment.
 */

export const GITHUB_URL = "https://github.com";
export const GITHUB_API_URL = "https://api.github.com";

/** Where git finds the repositories (a folder of bare repositories in tests), and the REST API (null: no sizes). */
export type GithubEndpoints = { git: string; api: string | null; fetchImpl?: typeof fetch };

const GITHUB: GithubEndpoints = { git: GITHUB_URL, api: GITHUB_API_URL };

/** Repositories asked at a time. */
const PARALLEL = 6;
/** The REST API lists 100 repositories a page; an organization's listing stops after this many pages. */
const MAX_PAGES = 100;
/** The Test button waits this long for every repository. */
const TEST_TIMEOUT_MS = 120_000;
/** git's output beyond this fails (a listing of refs is far smaller). */
const MAX_OUTPUT = 64 * 1024 * 1024;

/** The environment of git: the token as an HTTP header for github.com, nothing of the app's own. */
export function gitEnv(token: string, base: string = GITHUB_URL): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: path.resolve(config().DATA_DIR, "git-home"),
    TZ: config().TZ,
    LC_ALL: "C",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ALLOW_PROTOCOL: base.startsWith("https://") ? "https" : "file",
    // A transfer slower than 1 KB/s for 5 minutes stops.
    GIT_HTTP_LOW_SPEED_LIMIT: "1000",
    GIT_HTTP_LOW_SPEED_TIME: "300",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.${GITHUB_URL}/.extraheader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
  };
}

type GitResult = { code: number | null; stdout: string; stderr: string };

/**
 * Runs git with `env` only; rejects when `signal` stops it. git runs in a
 * process group of its own, which a stop ends as a whole: its helpers (such
 * as git-remote-https) would otherwise keep the output open.
 */
export function git(args: string[], env: Record<string, string>, signal?: AbortSignal): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const child = spawn(config().GIT_BINARY, args, {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const stop = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        // The group is gone already.
      }
    };
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = "";
    let failure: Error | null = null;
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) {
        failure ??= new Error("git answered with more than expected");
        stop();
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-20_000);
    });
    signal?.addEventListener("abort", stop, { once: true });
    child.once("error", (error) => {
      signal?.removeEventListener("abort", stop);
      reject(
        new Error(
          (error as NodeJS.ErrnoException).code === "ENOENT"
            ? "The git program is not installed"
            : "git could not start",
        ),
      );
    });
    child.once("close", (code) => {
      signal?.removeEventListener("abort", stop);
      if (signal?.aborted) reject(new Error("Stopped"));
      else if (failure) reject(failure);
      else resolve({ code, stdout: Buffer.concat(chunks).toString("utf8"), stderr });
    });
  });
}

/** git's reason in one line: its last fatal or error line, redacted. */
export function gitMessage(stderr: string, fallback: string): string {
  const lines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const line = lines.findLast((item) => /^(fatal|error):/i.test(item)) ?? lines.at(-1);
  return line ? redact(line.replace(/^(fatal|error):\s*/i, "")).slice(0, 300) : fallback;
}

/** GitHub answers "not found" for a repository that is not there or that the token may not read. */
const MISSING = /not found|does not appear to be a git repository|does not exist/i;

/** The refs of a remote: its lines (none: empty), missing, or why they could not be listed. */
type Refs = { state: "refs"; lines: string[] } | { state: "missing" } | { state: "failed"; message: string };

async function listRefs(url: string, env: Record<string, string>, signal: AbortSignal): Promise<Refs> {
  const result = await git(["ls-remote", "--", url], env, signal);
  if (result.code === 0) {
    return { state: "refs", lines: result.stdout.split("\n").filter((line) => line.trim() !== "") };
  }
  if (MISSING.test(result.stderr)) return { state: "missing" };
  return { state: "failed", message: gitMessage(result.stderr, `git exited with ${result.code}`) };
}

/** GitHub's merge refs of pull requests, as a pattern of git's `--exclude`. */
const MERGE_REFS = "refs/pull/*/merge";

/**
 * The version of a repository: the hash of its refs. GitHub's merge refs of
 * pull requests (`refs/pull/<n>/merge`) are left out, here and in the
 * bundle: GitHub computes them again now and then, without a change of the
 * repository.
 */
export function refsVersion(lines: string[]): string {
  const refs = lines
    .map((line) => line.trim())
    .filter((line) => line !== "" && !/\trefs\/pull\/\d+\/merge$/.test(line))
    .sort();
  return createHash("sha256").update(refs.join("\n")).digest("hex");
}

/** A request to the REST API, with the token, for at most 30 seconds. */
function api(url: string, token: string, endpoints: GithubEndpoints, signal: AbortSignal) {
  return (endpoints.fetchImpl ?? fetch)(url, {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "user-agent": "Backup",
      "x-github-api-version": "2022-11-28",
    },
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
}

/** GitHub redirects the old name of a renamed or transferred repository to its current one. */
async function repositoryInfo(
  repository: string,
  token: string,
  endpoints: GithubEndpoints,
  signal: AbortSignal,
): Promise<{ bytes: number | null; name: string | null } | null> {
  if (!endpoints.api || !GITHUB_REPOSITORY.test(repository)) return null;
  try {
    const response = await api(`${endpoints.api}/repos/${repository}`, token, endpoints, signal);
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const body = (await response.json()) as { size?: unknown; full_name?: unknown };
    return {
      bytes: typeof body.size === "number" && body.size >= 0 ? body.size * 1024 : null,
      name:
        typeof body.full_name === "string" && GITHUB_REPOSITORY.test(body.full_name) ? body.full_name : null,
    };
  } catch (error) {
    if (signal.aborted) throw error;
    return null;
  }
}

/** The repositories to back up; for an organization, with the sizes its listing says and the archived ones (in lowercase). */
type Selection = { repositories: string[]; sizes: Map<string, number>; archived: Set<string> };

/** A source saved before organizations names repositories only. */
const configOf = (source: SourceRow) => {
  const stored = source.config as Partial<GithubConfig>;
  return { organization: stored.organization ?? null, repositories: stored.repositories ?? [] };
};

/** The organization's repositories that are not archived, page by page from the REST API. */
export async function organizationRepositories(
  organization: string,
  token: string,
  endpoints: GithubEndpoints,
  signal: AbortSignal,
): Promise<Selection> {
  if (!endpoints.api) throw new Error("GitHub's API is needed to list an organization's repositories");
  const selection: Selection = { repositories: [], sizes: new Map(), archived: new Set() };
  for (let page = 1; ; page += 1) {
    if (page > MAX_PAGES) throw new Error(`${organization} has more than ${MAX_PAGES * 100} repositories`);
    const response = await api(
      `${endpoints.api}/orgs/${organization}/repos?type=all&per_page=100&page=${page}`,
      token,
      endpoints,
      signal,
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(
        response.status === 401
          ? "GitHub refused the token"
          : response.status === 404
            ? `GitHub has no organization ${organization}, or the token may not read it`
            : `GitHub refused to list the repositories of ${organization} (HTTP ${response.status})`,
      );
    }
    const body: unknown = await response.json();
    if (!Array.isArray(body)) throw new Error("GitHub answered the list of repositories in an unknown form");
    for (const item of body as { full_name?: unknown; archived?: unknown; size?: unknown }[]) {
      const name = item?.full_name;
      if (typeof name !== "string" || !GITHUB_REPOSITORY.test(name)) continue;
      if (item.archived === true) {
        selection.archived.add(name.toLowerCase());
        continue;
      }
      selection.repositories.push(name);
      if (typeof item.size === "number" && item.size >= 0) selection.sizes.set(name, item.size * 1024);
    }
    if (body.length < 100) break;
  }
  selection.repositories.sort();
  return selection;
}

function selectRepositories(
  config: ReturnType<typeof configOf>,
  token: string,
  endpoints: GithubEndpoints,
  signal: AbortSignal,
): Promise<Selection> {
  if (config.organization === null) {
    return Promise.resolve({ repositories: config.repositories, sizes: new Map(), archived: new Set() });
  }
  return organizationRepositories(config.organization, token, endpoints, signal);
}

/**
 * The organization's repositories that the last snapshot holds (their bundles in the copy, or only
 * their wikis') and that its listing no longer shows, not even as archived: renamed, moved, deleted,
 * or out of the token's reach (a new token that waits for the organization's approval sees only
 * public ones).
 */
async function unlisted(copy: string, organization: string, selection: Selection): Promise<string[]> {
  // A change in capitalization also changes the bundle path in a snapshot.
  const listed = new Set(selection.repositories);
  const found = new Set<string>();
  for (const owner of await readdir(copy, { withFileTypes: true }).catch(() => [])) {
    if (!owner.isDirectory() || owner.name.toLowerCase() !== organization.toLowerCase()) continue;
    for (const file of await readdir(path.join(copy, owner.name)).catch(() => [])) {
      if (!file.endsWith(".bundle")) continue;
      const name = file.slice(0, -(file.endsWith(".wiki.bundle") ? ".wiki.bundle" : ".bundle").length);
      const repository = `${owner.name}/${name}`;
      if (!listed.has(repository) && !selection.archived.has(repository.toLowerCase())) found.add(repository);
    }
  }
  return [...found].sort();
}

/**
 * A repository of the last backup that the organization's listing no longer shows, and what became
 * of it: renamed within the organization (the source backs it up under its new name, or leaves it out
 * as archived), moved to a name the source does not back up, or gone (deleted, or out of the token's
 * reach).
 */
type Missing =
  { repository: string; state: "renamed" | "moved"; name: string } | { repository: string; state: "gone" };

async function missingRepositories(
  copy: string,
  organization: string,
  selection: Selection,
  token: string,
  endpoints: GithubEndpoints,
  signal: AbortSignal,
): Promise<Missing[]> {
  // The listing determines the exact path used for the new bundle, including capitalization.
  const active = new Map(selection.repositories.map((name) => [name.toLowerCase(), name]));
  return inParallel(
    await unlisted(copy, organization, selection),
    PARALLEL,
    async (repository): Promise<Missing> => {
      const canonical = active.get(repository.toLowerCase());
      if (canonical) return { repository, state: "renamed", name: canonical };
      const name = (await repositoryInfo(repository, token, endpoints, signal))?.name;
      if (!name || name.toLowerCase() === repository.toLowerCase()) return { repository, state: "gone" };
      const listed = active.get(name.toLowerCase());
      if (listed || selection.archived.has(name.toLowerCase()))
        return { repository, state: "renamed", name: listed ?? name };
      return { repository, state: "moved", name };
    },
  );
}

/** Runs `work` for each item, `limit` at a time; the first error stops the rest from starting. */
async function inParallel<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const index = next;
      next += 1;
      try {
        results[index] = await work(items[index]!);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Whether the copy holds this file (owner/name), whatever the case of its name. */
async function inCopy(copy: string, file: string): Promise<boolean> {
  const [owner, name] = file.toLowerCase().split("/");
  for (const folder of await readdir(copy, { withFileTypes: true }).catch(() => [])) {
    if (!folder.isDirectory() || folder.name.toLowerCase() !== owner) continue;
    const entries = await readdir(path.join(copy, folder.name), { withFileTypes: true }).catch(() => []);
    if (entries.some((entry) => entry.isFile() && entry.name.toLowerCase() === name)) return true;
  }
  return false;
}

const bundlePath = (repository: string) => `${repository}.bundle`;
const wikiPath = (repository: string) => `${repository}.wiki.bundle`;
const remoteUrl = (base: string, repository: string, wiki: boolean) =>
  `${base.replace(/\/+$/, "")}/${repository}${wiki ? ".wiki" : ""}.git`;

/** What GitHub says about one repository: its refs, its wiki's (when it has refs), its size. */
type Checked = { repository: string; refs: Refs; wiki: Refs | null; bytes: number | null };

async function checkRepository(
  repository: string,
  token: string,
  endpoints: GithubEndpoints,
  signal: AbortSignal,
  knownBytes?: number,
): Promise<Checked> {
  const env = gitEnv(token, endpoints.git);
  const refs = await listRefs(remoteUrl(endpoints.git, repository, false), env, signal);
  if (refs.state !== "refs") return { repository, refs, wiki: null, bytes: null };
  // Without pages, a wiki has no repository: GitHub answers "not found", as for a wiki that is off.
  const wiki = await listRefs(remoteUrl(endpoints.git, repository, true), env, signal);
  const bytes =
    refs.lines.length > 0
      ? (knownBytes ?? (await repositoryInfo(repository, token, endpoints, signal))?.bytes ?? null)
      : null;
  return { repository, refs, wiki, bytes };
}

const refusal = (refs: Refs) =>
  refs.state === "failed" ? refs.message : "not found, or the token may not read it";

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
/** The first three names, and an ellipsis for the rest. */
const some = (names: string[]) => `${names.slice(0, 3).join(", ")}${names.length > 3 ? ", …" : ""}`;

/** Can the token read every repository, and how much is there? */
export async function testGithub(
  source: SourceRow,
  endpoints: GithubEndpoints = GITHUB,
): Promise<SourceTest> {
  const config = configOf(source);
  const token = sourceSecret(source, "token");
  const signal = AbortSignal.timeout(TEST_TIMEOUT_MS);
  let selection: Selection;
  let checked: Checked[];
  let missing: Missing[];
  try {
    selection = await selectRepositories(config, token, endpoints, signal);
    checked = await inParallel(selection.repositories, PARALLEL, (repository) =>
      checkRepository(repository, token, endpoints, signal, selection.sizes.get(repository)),
    );
    missing =
      config.organization === null
        ? []
        : await missingRepositories(
            stagingDir(source.id),
            config.organization,
            selection,
            token,
            endpoints,
            signal,
          );
  } catch (error) {
    return {
      ok: false,
      message: signal.aborted
        ? "GitHub took too long to answer. Try again later."
        : error instanceof Error
          ? error.message
          : "GitHub could not be reached",
      items: null,
      bytes: null,
      freeBytes: null,
    };
  }
  const { repositories } = selection;
  const archived = selection.archived.size;
  if (repositories.length === 0) {
    return {
      ok: false,
      message: `${config.organization} has no active repositories${archived > 0 ? ` (${archived} archived)` : ""}`,
      items: null,
      bytes: null,
      freeBytes: null,
    };
  }
  const refused = checked.filter((item) => item.refs.state !== "refs");
  if (refused.length > 0) {
    const named = refused
      .slice(0, 3)
      .map((item) => `${item.repository} (${refusal(item.refs)})`)
      .join(", ");
    return {
      ok: false,
      message: `GitHub refused ${refused.length} of ${plural(repositories.length, "repository", "repositories")}: ${named}${refused.length > 3 ? ", …" : ""}`,
      items: null,
      bytes: null,
      freeBytes: null,
    };
  }
  const filled = checked.filter((item) => item.refs.state === "refs" && item.refs.lines.length > 0);
  const empty = checked.length - filled.length;
  const wikis = checked.filter((item) => item.wiki?.state === "refs" && item.wiki.lines.length > 0).length;
  const wikiFailures = checked.filter((item) => item.wiki?.state === "failed").length;
  const sizes = filled.map((item) => item.bytes).filter((bytes): bytes is number => bytes !== null);
  const renamed = missing.flatMap((item) =>
    item.state === "renamed" ? [`${item.repository} → ${item.name}`] : [],
  );
  const lost = missing.flatMap((item) =>
    item.state === "renamed"
      ? []
      : [item.state === "moved" ? `${item.repository} → ${item.name}` : item.repository],
  );
  const notes = [
    renamed.length > 0
      ? `${plural(renamed.length, "repository was", "repositories were")} renamed since the last backup (${some(renamed)}); runs follow the new ${renamed.length === 1 ? "name" : "names"}`
      : null,
    lost.length > 0
      ? `${plural(lost.length, "repository", "repositories")} of the last backup ${lost.length === 1 ? "is" : "are"} no longer listed for the token (${some(lost)}); runs keep ${lost.length === 1 ? "its" : "their"} last backup`
      : null,
    archived > 0
      ? `${plural(archived, "archived repository is", "archived repositories are")} left out`
      : null,
    empty > 0 ? `${plural(empty, "repository is", "repositories are")} empty` : null,
    wikiFailures > 0 ? `${plural(wikiFailures, "wiki", "wikis")} could not be checked` : null,
  ].filter((note): note is string => note !== null);
  return {
    ok: true,
    message: `GitHub answers: ${plural(filled.length, "repository", "repositories")} and ${plural(wikis, "wiki", "wikis")} to back up.${notes.length > 0 ? ` ${notes.join("; ")}.` : ""}`,
    items: filled.length + wikis,
    // Known only when GitHub said the size of each.
    bytes:
      sizes.length > 0 && sizes.length === filled.length
        ? sizes.reduce((sum, bytes) => sum + bytes, 0)
        : null,
    freeBytes: await freeBytes(stagingDir(source.id)),
  };
}

/**
 * The source for the backup: lists the refs of each repository and its wiki,
 * and bundles the repositories it is given. A repository that cannot be
 * listed keeps its last bundle, and so does a wiki that went missing; when
 * none can be listed, the run fails.
 */
export function githubOutline(
  source: SourceRow,
  options: { signal: AbortSignal; log: (line: string) => Promise<void>; endpoints?: GithubEndpoints },
): OutlineSource {
  const config = configOf(source);
  const endpoints = options.endpoints ?? GITHUB;
  const token = sourceSecret(source, "token");
  const env = gitEnv(token, endpoints.git);
  /** The copy: every file of the last snapshot is there (empty). */
  const copy = stagingDir(source.id);
  /** The remote of each listed bundle. */
  const remotes = new Map<string, string>();
  return {
    // A repository whose size GitHub does not say, and a wiki, may be of any size:
    // each is a part of its own (planParts).
    unknownSize: Number.MAX_SAFE_INTEGER,
    async list(previous) {
      const selection = await selectRepositories(config, token, endpoints, options.signal);
      const { repositories, sizes } = selection;
      const archived = selection.archived.size;
      if (config.organization !== null) {
        // None at all: fail rather than save a snapshot without the repositories.
        if (repositories.length === 0) throw new Error(`${config.organization} has no active repositories`);
        await options.log(
          `Listing ${plural(repositories.length, "active repository", "active repositories")} of ${config.organization}${archived > 0 ? `; ${plural(archived, "archived one is", "archived ones are")} left out` : ""}`,
        );
      } else {
        await options.log(`Listing ${plural(repositories.length, "repository", "repositories")}`);
      }
      const checked = await inParallel(repositories, PARALLEL, (repository) =>
        checkRepository(repository, token, endpoints, options.signal, sizes.get(repository)),
      );
      options.signal.throwIfAborted();
      const items: OutlineItem[] = [];
      const errors: string[] = [];
      const warnings: string[] = [];
      /**
       * Bundles whose state is unknown: they stay as they are, whatever the case of their name (the last
       * snapshot may write it as it was typed, an organization's listing as GitHub writes it).
       */
      const kept = new Set<string>();
      const keep = (file: string) => kept.add(file.toLowerCase());
      remotes.clear();
      for (const { repository, refs, wiki, bytes } of checked) {
        if (refs.state !== "refs") {
          keep(bundlePath(repository));
          keep(wikiPath(repository));
          errors.push(`${repository}: ${refusal(refs)}`);
          continue;
        }
        // An empty repository has nothing to back up: it is left out without a warning.
        if (refs.lines.length > 0) {
          items.push({
            path: bundlePath(repository),
            version: refsVersion(refs.lines),
            size: bytes,
            modTime: null,
          });
          remotes.set(bundlePath(repository), remoteUrl(endpoints.git, repository, false));
        }
        if (wiki?.state === "failed") {
          keep(wikiPath(repository));
          errors.push(`${repository} wiki: ${wiki.message}`);
        } else if (wiki?.state === "refs" && wiki.lines.length > 0) {
          items.push({
            path: wikiPath(repository),
            version: refsVersion(wiki.lines),
            size: null,
            modTime: null,
          });
          remotes.set(wikiPath(repository), remoteUrl(endpoints.git, repository, true));
        } else if (wiki?.state === "missing" && (await inCopy(copy, wikiPath(repository)))) {
          // The last snapshot holds the wiki (the copy has its empty file): deleted, or out of
          // the token's reach.
          keep(wikiPath(repository));
          warnings.push(
            `${repository}: the wiki is gone or can no longer be read; the snapshot keeps its last backup`,
          );
        }
      }
      if (config.organization !== null) {
        const listed = new Set(items.map((item) => item.path.toLowerCase()));
        const missing = await missingRepositories(
          copy,
          config.organization,
          selection,
          token,
          endpoints,
          options.signal,
        );
        for (const item of missing) {
          const { repository } = item;
          if (item.state === "renamed" && selection.archived.has(item.name.toLowerCase())) {
            // Archived under its new name: left out, as every archived repository.
            await options.log(`${repository} was renamed to ${item.name}, which is archived: it is left out`);
            continue;
          }
          if (item.state === "renamed") {
            await options.log(
              `${repository} was renamed to ${item.name}: it is backed up under its new name`,
            );
            // Only the last snapshot proves a replacement exists at this exact path. The local
            // copy can contain an interrupted download. Treat the wiki and repository separately.
            for (const [old, now, wiki] of [
              [bundlePath(repository), bundlePath(item.name), false],
              [wikiPath(repository), wikiPath(item.name), true],
            ] as const) {
              const included = listed.has(now.toLowerCase()) || kept.has(now.toLowerCase());
              if (included && previous.has(now)) continue;
              if (!(await inCopy(copy, old))) continue;
              keep(old);
              if (included) continue;
              warnings.push(
                wiki
                  ? `${repository}: renamed to ${item.name}, whose wiki is gone or can no longer be read; the snapshot keeps the wiki's last backup`
                  : `${repository}: renamed to ${item.name}, which has nothing to back up; the snapshot keeps its last backup`,
              );
            }
            continue;
          }
          warnings.push(
            item.state === "moved"
              ? `${repository}: GitHub now calls it ${item.name}, which this source does not back up; the snapshot keeps its last backup`
              : `${repository}: GitHub no longer lists it (deleted, or out of the token's reach); the snapshot keeps its last backup`,
          );
          keep(bundlePath(repository));
          keep(wikiPath(repository));
        }
      }
      if (checked.every((item) => item.refs.state !== "refs")) {
        throw new Error(
          `GitHub refused every repository: ${errors[0] ?? "no answer"}${errors.length > 1 ? ` (and ${errors.length - 1} more)` : ""}`,
        );
      }
      if (errors.length > 0) {
        warnings.push(
          `${plural(errors.length, "repository or wiki", "repositories or wikis")} could not be listed; the snapshot keeps their last backup, if any`,
        );
      }
      return { items, errors, warnings, keep: (file) => kept.has(file.toLowerCase()) };
    },
    async fetch(batch, root) {
      const failures: FetchFailure[] = [];
      // Clones live beside the copy, never in it; one an interrupted run left goes now.
      const work = path.join(outlineStateDir(source.id), "git");
      await rm(work, { recursive: true, force: true });
      await mkdir(work, { recursive: true });
      for (const item of batch) {
        options.signal.throwIfAborted();
        const remote = remotes.get(item.path);
        if (!remote) {
          failures.push({ path: item.path, message: "not in the listing" });
          continue;
        }
        const clone = await mkdtemp(path.join(work, "clone-"));
        const target = path.join(root, item.path);
        const temporary = `${target}.${randomBytes(4).toString("hex")}.download`;
        try {
          const cloned = await git(
            ["clone", "--mirror", "--quiet", "--", remote, clone],
            env,
            options.signal,
          );
          if (cloned.code !== 0) {
            failures.push({ path: item.path, message: gitMessage(cloned.stderr, "the clone failed") });
            continue;
          }
          await mkdir(path.dirname(target), { recursive: true });
          // Every ref but GitHub's merge refs of pull requests, as in the version (refsVersion).
          const bundled = await git(
            ["-C", clone, "bundle", "create", temporary, `--exclude=${MERGE_REFS}`, "--all"],
            env,
            options.signal,
          );
          if (bundled.code !== 0) {
            await rm(temporary, { force: true });
            failures.push({ path: item.path, message: gitMessage(bundled.stderr, "the bundle failed") });
            continue;
          }
          await rename(temporary, target);
        } catch (error) {
          await rm(temporary, { force: true });
          if (options.signal.aborted) throw error;
          failures.push({
            path: item.path,
            message: error instanceof Error ? redact(error.message) : "the clone failed",
          });
        } finally {
          await rm(clone, { recursive: true, force: true });
        }
      }
      await rm(work, { recursive: true, force: true });
      return failures;
    },
  };
}
