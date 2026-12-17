import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encryptSecret } from "../core/crypto";
import { removeOutline, stagingDir } from "./outline";
import type { SourceRow } from "./service";
import { tallyOutline } from "./tally";

const source = {
  id: randomUUID(),
  kind: "tally",
  secrets: { apiKey: encryptSecret("tly-test-key") },
} as unknown as SourceRow;
const root = stagingDir(source.id);
const draft = { id: "draft", status: "DRAFT", settings: {}, blocks: [] };
const published = { ...draft, id: "live", status: "PUBLISHED" };
const first = { items: [published], page: 1, total: 1, hasMore: false };
const empty = {
  page: 1,
  hasMore: false,
  totalNumberOfSubmissionsPerFilter: { completed: 0 },
  questions: [],
  submissions: [],
};
const submission = { id: "one", formId: "live", isCompleted: true, responses: [] };

afterEach(async () => {
  await removeOutline(source.id);
});

function setup(...answers: (Response | object)[]) {
  const calls: Request[] = [];
  const sleep = vi.fn(async (_ms: number) => {});
  const controller = new AbortController();
  const outline = tallyOutline(source, {
    sleep,
    log: async () => {},
    signal: controller.signal,
    fetchImpl: async (url, init) => {
      calls.push(new Request(url, init));
      const next = answers.shift();
      if (!next) return new Response(null, { status: 404 });
      return next instanceof Response ? next : Response.json(next);
    },
  });
  return { calls, sleep, controller, outline };
}

describe("Tally Forms", () => {
  it("pages through all forms, including drafts, and each form's completed submissions", async () => {
    const totals = { completed: 2, partial: 3 };
    const { outline, calls, sleep } = setup(
      new Response(null, { status: 429, headers: { "retry-after": "5" } }),
      { ...first, hasMore: true, total: 2 },
      { ...first, page: 2, total: 2, items: [draft] },
      published,
      { ...empty, totalNumberOfSubmissionsPerFilter: totals, hasMore: true, submissions: [submission] },
      {
        ...empty,
        // A submission after the cutoff increases the live count but stays off these pages.
        totalNumberOfSubmissionsPerFilter: { ...totals, completed: 3 },
        page: 2,
        submissions: [{ ...submission, id: "two" }],
      },
      draft,
      empty,
    );
    const { items } = await outline.list(new Map());
    expect(sleep).toHaveBeenCalledWith(5000);
    const cutoff = new URL(calls[4]!.url).searchParams.get("endDate");
    expect(cutoff).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(new URL(calls[5]!.url).searchParams.get("endDate")).toBe(cutoff);
    expect(calls.map((call) => call.url.slice("https://api.tally.so".length).split("&endDate=")[0])).toEqual([
      "/forms?limit=500&page=1",
      "/forms?limit=500&page=1",
      "/forms?limit=500&page=2",
      "/forms/live",
      "/forms/live/submissions?filter=completed&limit=500&page=1",
      "/forms/live/submissions?filter=completed&limit=500&page=2",
      "/forms/draft",
      "/forms/draft/submissions?filter=completed&limit=500&page=1",
    ]);
    expect(await outline.fetch(items, root)).toEqual([]);
    expect(JSON.parse(await readFile(path.join(root, "forms/draft/form.json"), "utf8"))).toEqual(draft);
    expect(JSON.parse(await readFile(path.join(root, "forms/live/submissions-2.ndjson"), "utf8"))).toEqual({
      ...submission,
      id: "two",
    });
  });

  it.each([
    [{ ...first, items: [], total: 0 }],
    [{ ...first, items: [{ id: "../bad" }] }],
    [{ ...first, total: 2 }],
    [
      { ...first, total: 2, hasMore: true },
      { ...first, total: 2, page: 2 },
    ],
    [
      { ...first, total: 3, hasMore: true },
      { ...first, items: [draft], page: 2, total: 2 },
    ],
    [first, { id: "live", settings: {} }],
    [first, published, { ...empty, totalNumberOfSubmissionsPerFilter: { completed: 1 } }],
    [
      first,
      published,
      {
        ...empty,
        submissions: [submission, submission],
        totalNumberOfSubmissionsPerFilter: { completed: 2 },
      },
    ],
  ])("rejects an empty, unsafe or incomplete export (%#)", async (...pages) => {
    const { outline } = setup(...pages);
    await expect(outline.list(new Map())).rejects.toThrow(/Tally/);
  });

  it("ignores link answers and rejects unsafe redirects and short uploads without publishing partial files", async () => {
    const url = "https://storage.tally.so/private/report?accessToken=secret";
    const { outline, calls } = setup(
      first,
      published,
      {
        ...empty,
        totalNumberOfSubmissionsPerFilter: { completed: 1 },
        questions: [
          { id: "files", type: "FILE_UPLOAD" },
          { id: "link", type: "INPUT_LINK" },
          { id: "sign", type: "SIGNATURE" },
        ],
        submissions: [
          {
            ...submission,
            responses: [
              { id: "a", questionId: "link", answer: "https://example.org" },
              {
                id: "b",
                questionId: "files",
                answer: [
                  { id: "unsafe", url: "https://storage.tally.so.example.org/private/image" },
                  { id: "redirect", url },
                  { id: "short", url, size: 2 },
                ],
              },
              { id: "c", questionId: "sign", answer: [{ id: "signature", url, size: 3 }] },
            ],
          },
        ],
      },
      Response.redirect("https://example.org/untrusted"),
      new Response("a"),
      new Response("abc"),
    );
    const { items } = await outline.list(new Map());
    const failures = await outline.fetch(items, root);
    expect(failures.map((f) => f.path?.split("/").at(-1))).toEqual(["unsafe", "redirect", "short"]);
    expect(JSON.stringify(failures)).not.toContain("secret");
    expect(calls.slice(3).map((r) => [r.url, r.headers.get("authorization"), r.redirect])).toEqual(
      Array(3).fill([url, null, "manual"]),
    );
    expect(await readdir(path.join(root, "forms/live/uploads/one"))).toEqual(["signature"]);
  });

  it("waits out a rate limit without a Retry-After header", async () => {
    const { outline, sleep } = setup(new Response(null, { status: 429 }), first, published, empty);
    await outline.list(new Map());
    expect(sleep).toHaveBeenCalledWith(15_000);
  });

  it("keeps an upload even when Tally no longer lists its question", async () => {
    const url = "https://storage.tally.so/private/report?accessToken=secret";
    const { outline } = setup(
      first,
      published,
      {
        ...empty,
        totalNumberOfSubmissionsPerFilter: { completed: 1 },
        submissions: [
          { ...submission, responses: [{ id: "a", questionId: "gone", answer: [{ id: "file", url }] }] },
        ],
      },
      new Response("contents"),
    );
    const { items } = await outline.list(new Map());
    expect(await outline.fetch(items, root)).toEqual([]);
    expect(await readFile(path.join(root, "forms/live/uploads/one/file"), "utf8")).toBe("contents");
    expect(await readFile(path.join(root, "forms/live/submissions-1.ndjson"), "utf8")).not.toContain(
      "secret",
    );
  });

  it("stops a cancelled backup before sending a request", async () => {
    const { controller, outline, calls } = setup(first);
    controller.abort();
    await expect(outline.list(new Map())).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toHaveLength(0);
  });
});
