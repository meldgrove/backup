import { createWriteStream } from "node:fs";
import { copyFile, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as wait } from "node:timers/promises";
import type { SourceTest } from "@backup/shared/api/sources";
import * as Sentry from "@sentry/node";
import { z } from "zod";
import { sha256Hex } from "../core/crypto";
import { outlineStateDir, type FetchFailure, type OutlineItem, type OutlineSource } from "./outline";
import { sourceSecret, type SourceRow } from "./service";

// Only IDs go into paths. A respondent's original file name stays in the answer.
const id = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const count = z.int().nonnegative();
const pagination = { page: z.int().positive(), hasMore: z.boolean() };
const forms = z.object({
  ...pagination,
  total: count,
  items: z.array(z.object({ id })),
});
const form = z.looseObject({
  id,
  blocks: z.array(z.unknown()),
  settings: z.looseObject({}),
});
const answer = z.looseObject({ id, questionId: id, answer: z.json() });
const submissions = z.object({
  ...pagination,
  totalNumberOfSubmissionsPerFilter: z.object({ completed: count }),
  questions: z.array(z.looseObject({ id, type: z.string() })),
  submissions: z.array(
    z.looseObject({
      id,
      formId: id,
      isCompleted: z.boolean(),
      responses: z.array(answer),
    }),
  ),
});
const upload = z.looseObject({
  id,
  url: z.string(),
  size: count.nullish(),
});

type Options = { signal: AbortSignal; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> };

class TallyError extends Error {}

/** Tally allows 100 requests a minute. Pin the version so older keys also get paginated lists. */
function client(source: SourceRow, { signal, fetchImpl = fetch, sleep }: Options) {
  const key = sourceSecret(source, "apiKey");
  const pause = sleep ?? ((ms: number) => wait(ms, undefined, { signal }));
  let next = 0;
  return async function get<T>(route: string, schema: z.ZodType<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const delay = next - Date.now();
      if (delay > 0) await pause(delay);
      signal.throwIfAborted();
      next = Date.now() + 610;
      const response = await fetchImpl(`https://api.tally.so${route}`, {
        headers: { authorization: `Bearer ${key}`, "tally-version": "2026-12-09" },
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
      }).catch(() => null);
      signal.throwIfAborted();
      if (response?.ok) {
        const parsed = schema.safeParse(await response.json().catch(() => null));
        if (!parsed.success) throw new TallyError("Tally returned incomplete data");
        return parsed.data;
      }
      await response?.body?.cancel();
      if (response?.status === 401) throw new TallyError("Tally refused the API key");
      if (response?.status === 403)
        throw new TallyError("Tally denied access. Check the API key's permissions.");
      if (attempt >= 4 || (response && response.status < 500 && response.status !== 429)) {
        throw new TallyError(response ? `Tally answered HTTP ${response.status}` : "Tally is not reachable");
      }
      const retry = Number(response?.headers.get("retry-after"));
      const fallback = response?.status === 429 ? 15 : 2 ** attempt;
      await pause(1000 * (retry > 0 ? Math.min(retry, 120) : fallback));
    }
  };
}

const empty = "Tally found no forms. Check which workspaces the API key can access.";

export async function testTally(source: SourceRow): Promise<SourceTest> {
  const signal = AbortSignal.timeout(90_000);
  const sizes = { bytes: null, freeBytes: null };
  try {
    const get = client(source, { signal });
    const { total, items } = await get("/forms?limit=1", forms);
    if (!total || !items.length) return { ...sizes, ok: false, items: 0, message: empty };
    return {
      ...sizes,
      ok: true,
      items: total,
      message: `Tally found ${total} ${total === 1 ? "form" : "forms"} across all accessible workspaces.`,
    };
  } catch (error) {
    return {
      ...sizes,
      ok: false,
      items: null,
      message: error instanceof TallyError ? error.message : "Could not connect to Tally",
    };
  }
}

/** Don't accept a truncated list or repeat a page if a list moves during pagination. */
function checkPage(
  page: number,
  result: { page: number; hasMore: boolean },
  seen: number,
  total: number,
  expected = total,
) {
  const hasMore = seen < total;
  if (result.page !== page || result.hasMore !== hasMore || seen > total || total !== expected) {
    throw new TallyError("Tally's list is incomplete or changed during the backup. Try again.");
  }
  return total;
}

async function listForms(get: ReturnType<typeof client>) {
  const ids = new Set<string>();
  let expected: number | undefined;
  for (let page = 1; ; page++) {
    const result = await get(`/forms?limit=500&page=${page}`, forms);
    for (const { id } of result.items) {
      if (ids.has(id)) throw new TallyError("Tally repeated a form during the backup. Try again.");
      ids.add(id);
    }
    expected = checkPage(page, result, ids.size, result.total, expected);
    if (!result.hasMore) break;
    if (!result.items.length) throw new TallyError("Tally returned an empty page of forms");
  }
  if (!ids.size) throw new TallyError(empty);
  return ids;
}

/** Never follow a link supplied as an ordinary answer, or forward the API key to storage. */
function storageUrl(value: string) {
  const url = URL.parse(value);
  return (
    url?.protocol === "https:" &&
    !url.username &&
    !url.password &&
    (url.origin === "https://storage.tally.so" ||
      (url.origin === "https://storage.googleapis.com" &&
        /^\/tally-response-assets(-[a-z]+)?\//.test(url.pathname)))
  );
}

async function download(
  value: string,
  target: string,
  size: number | null,
  { signal, fetchImpl = fetch }: Options,
) {
  let url = value;
  for (let hop = 0; hop <= 3 && storageUrl(url); hop++) {
    const response = await Sentry.suppressTracing(() =>
      fetchImpl(url, {
        redirect: "manual",
        signal: AbortSignal.any([signal, AbortSignal.timeout(3_600_000)]),
      }),
    );
    if (response.status === 200 && response.body) {
      await pipeline(response.body, createWriteStream(target), { signal });
      if (size !== null && (await stat(target)).size !== size) return "the upload was incomplete";
      return null;
    }
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || !location) return `HTTP ${response.status}`;
    url = new URL(location, url).href;
  }
  return "unrecognized Tally storage address";
}

/** Spool one page at a time beside the outline. Signed file links stay in memory only. */
export function tallyOutline(
  source: SourceRow,
  options: Options & { log: (line: string) => Promise<void> },
): OutlineSource {
  const get = client(source, options);
  const spool = path.join(outlineStateDir(source.id), "spool");
  const urls = new Map<string, string>();
  const items: OutlineItem[] = [];

  async function save(file: string, content: string) {
    await writeFile(path.join(spool, file), content);
    items.push({ path: file, version: sha256Hex(content), modTime: null, size: Buffer.byteLength(content) });
  }

  function filesOf(response: z.infer<typeof answer>, folder: string) {
    const files = Array.isArray(response.answer) ? response.answer : [response.answer];
    return files.map((value) => {
      const file = upload.safeParse(value);
      if (!file.success) throw new TallyError("Tally returned an unreadable file reference");
      const { url, size, ...metadata } = file.data;
      const filePath = `${folder}/${metadata.id}`;
      if (!urls.has(filePath)) {
        urls.set(filePath, url);
        items.push({
          path: filePath,
          version: `${metadata.id}:${size ?? ""}`,
          modTime: null,
          size: size ?? null,
        });
      }
      return { ...metadata, size: size ?? null, path: filePath };
    });
  }

  async function exportForm(formId: string) {
    const folder = `forms/${formId}`;
    const detail = await get(`/${folder}`, form);
    if (detail.id !== formId) throw new TallyError("Tally returned the wrong form");
    await mkdir(path.join(spool, folder), { recursive: true });
    await save(`${folder}/form.json`, JSON.stringify(detail, null, 2));
    const seen = new Set<string>();
    // New submissions appear first and would otherwise shift later pages.
    const endDate = encodeURIComponent(new Date().toISOString());
    let expected: number | undefined;
    for (let page = 1; ; page++) {
      const result = await get(
        `/${folder}/submissions?filter=completed&limit=500&page=${page}&endDate=${endDate}`,
        submissions,
      );
      if (page === 1) await save(`${folder}/questions.json`, JSON.stringify(result.questions, null, 2));
      const types = new Map(result.questions.map((q) => [q.id, q.type]));
      const lines: string[] = [];
      for (const { previewUrl: _, pdfUrl: __, ...submission } of result.submissions) {
        if (!submission.isCompleted) continue;
        if (submission.formId !== formId || seen.has(submission.id)) {
          throw new TallyError("Tally returned an unexpected or repeated submission. Try again.");
        }
        seen.add(submission.id);
        for (const response of submission.responses) {
          if (response.answer === null) continue;
          const type = types.get(response.questionId);
          // A deleted question can leave only the file metadata in its answers.
          if (type !== "FILE_UPLOAD" && type !== "SIGNATURE") {
            if (type !== undefined) continue;
            const values = Array.isArray(response.answer) ? response.answer : [response.answer];
            if (!values.some((value) => upload.safeParse(value).success)) continue;
          }
          response.answer = filesOf(response, `${folder}/uploads/${submission.id}`);
          delete response.formattedAnswer;
        }
        lines.push(JSON.stringify(submission));
      }
      // Check completeness against page one even if the live counter grows after the cutoff.
      expected ??= result.totalNumberOfSubmissionsPerFilter.completed;
      checkPage(page, result, seen.size, expected);
      if (lines.length) await save(`${folder}/submissions-${page}.ndjson`, lines.join("\n") + "\n");
      if (!result.hasMore) break;
      if (!lines.length) throw new TallyError("Tally returned an empty page of submissions");
    }
    return seen.size;
  }

  return {
    async list() {
      await rm(spool, { recursive: true, force: true });
      const ids = await listForms(get);
      await options.log(`Reading ${ids.size} Tally form(s) and their completed submissions`);
      let total = 0;
      for (const formId of ids) total += await exportForm(formId);
      await options.log(`Found ${total} completed submission(s) and ${urls.size} upload(s)`);
      return { items };
    },
    async fetch(batch, root) {
      const failures: FetchFailure[] = [];
      for (const item of batch) {
        options.signal.throwIfAborted();
        const target = path.join(root, item.path);
        await mkdir(path.dirname(target), { recursive: true });
        const temporary = `${target}.part`;
        const url = urls.get(item.path);
        try {
          if (url === undefined) {
            await copyFile(path.join(spool, item.path), temporary);
          } else {
            const error = await download(url, temporary, item.size, options).catch(
              () => "the download broke off",
            );
            options.signal.throwIfAborted();
            if (error) {
              failures.push({ path: item.path, message: error });
              continue;
            }
          }
          await rename(temporary, target);
        } finally {
          await rm(temporary, { force: true });
        }
      }
      return failures;
    },
    async close() {
      await rm(spool, { recursive: true, force: true });
    },
  };
}
