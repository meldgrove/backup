import { readFileSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type * as Sentry from "@sentry/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encryptSecret } from "../core/crypto";
import type { Repository } from "../restic/restic";
import {
  fileName,
  fileVersion,
  NOTION_VERSION,
  notionOutline,
  spoolDir,
  testNotion,
  type NotionObject,
} from "./notion";
import { backupOutline, removeOutline, type Listing } from "./outline";
import type { SourceRow } from "./service";
import { skipRules } from "./skip";

/** Whether Sentry's tracing is suppressed right now (it records outgoing requests otherwise). */
const tracing = vi.hoisted(() => ({ suppressed: false }));
vi.mock("@sentry/node", async (importOriginal) => ({
  ...(await importOriginal<typeof Sentry>()),
  suppressTracing: <T>(callback: () => T): T => {
    tracing.suppressed = true;
    try {
      return callback();
    } finally {
      tracing.suppressed = false;
    }
  },
}));

const A = "aaaaaaaa-0000-4000-8000-00000000000a";
const B = "bbbbbbbb-0000-4000-8000-00000000000b";
const C = "cccccccc-0000-4000-8000-00000000000c";
const D = "dddddddd-0000-4000-8000-00000000000d";
const E = "eeeeeeee-0000-4000-8000-00000000000e";
const F = "ffffffff-0000-4000-8000-00000000000f";
const DATABASE = "dadadada-0000-4000-8000-000000000001";
const PARAGRAPH = "10000000-0000-4000-8000-000000000001";
const TOGGLE = "10000000-0000-4000-8000-000000000002";
const IMAGE = "10000000-0000-4000-8000-000000000003";
const LINK = "10000000-0000-4000-8000-000000000004";
const CALLOUT = "10000000-0000-4000-8000-000000000005";
const ROW = "20000000-0000-4000-8000-000000000001";
const INLINE = "dadadada-0000-4000-8000-000000000002";
const INLINE_SOURCE = "dbdbdbdb-0000-4000-8000-000000000002";
const CHILD = B;
const OLD = "2026-11-01T10:00:00.000Z";
const TOKEN = "ntn_secret";

/** A Notion-hosted file's address; SIG becomes a new signature in each answer. */
const hosted = (file: string, name: string) => ({
  type: "file",
  file: { url: `https://files.example.org/space/${file}/${name}?X-Amz-Signature=SIG`, expiry_time: OLD },
});
const title = (text: string) => ({ id: "title", type: "title", title: [{ plain_text: text }] });
const block = (id: string, type: string, value: unknown, hasChildren = false): NotionObject => ({
  object: "block",
  id,
  type,
  has_children: hasChildren,
  last_edited_time: OLD,
  [type]: value,
});

/** A stand-in for Notion's API and its file storage, two results per page of every list. */
function fakeNotion() {
  const pages: Record<string, NotionObject> = {
    [A]: {
      object: "page",
      id: A,
      last_edited_time: OLD,
      parent: { type: "workspace", workspace: true },
      url: "https://notion.example.org/Handbook",
      cover: { type: "external", external: { url: "https://example.org/cover.png" } },
      properties: {
        title: title("Handbook"),
        Attachments: {
          id: "a%3Bb",
          type: "files",
          files: [
            { name: "Contract.pdf", ...hosted("f-contract", "Contract.pdf") },
            { name: "Elsewhere", type: "external", external: { url: "https://example.org/file.pdf" } },
          ],
        },
      },
    },
    [B]: {
      object: "page",
      id: B,
      last_edited_time: OLD,
      parent: { type: "page_id", page_id: A },
      url: "https://notion.example.org/Onboarding",
      properties: { title: title("Onboarding") },
    },
  };
  const children: Record<string, NotionObject[]> = {
    [A]: [
      block(PARAGRAPH, "paragraph", { rich_text: [{ plain_text: "Welcome" }] }),
      block(TOGGLE, "toggle", { rich_text: [] }, true),
      block(LINK, "file", {
        type: "external",
        external: { url: "https://example.org/a.pdf" },
        name: "a.pdf",
      }),
      block(CHILD, "child_page", { title: "Onboarding" }, true),
    ],
    [TOGGLE]: [block(IMAGE, "image", { caption: [], ...hosted("f-photo", "photo%201.png") })],
    [B]: [],
  };
  const dataSources: Record<string, NotionObject> = {
    [D]: {
      object: "data_source",
      id: D,
      last_edited_time: OLD,
      title: [{ plain_text: "Tasks" }],
      parent: { type: "database_id", database_id: DATABASE },
      properties: { Name: { id: "title", type: "title", title: {} } },
    },
  };
  const files: Record<string, string> = {
    "/space/f-photo/photo%201.png": "photo",
    "/space/f-contract/Contract.pdf": "contract",
  };
  const state = {
    pages,
    children,
    dataSources,
    files,
    /** IDs search returns, in order. */
    search: [A, B, D] as string[],
    /** The rows (page IDs) of each data source, as its query returns them. */
    rows: { [D]: [] } as Record<string, string[]>,
    /** Data sources whose query stops at Notion's limit. */
    capped: new Set<string>(),
    /** The data sources of each database. */
    databases: {} as Record<string, string[]>,
    /** Every value of a page's property, by "<page id>/<property id>", as property items. */
    properties: {} as Record<string, NotionObject[]>,
    /** A rollup's final result, by "<page id>/<property id>": earlier pages of its values say "incomplete". */
    rollups: {} as Record<string, { type: string; function: string; [key: string]: unknown }>,
    /** Lists that go wrong, by "METHOD /path": more without a cursor, or the same cursor again. */
    brokenLists: {} as Record<string, "no cursor" | "same cursor">,
    /** Pages, blocks and data sources Notion answers 404 for. */
    missing: new Set<string>(),
    /** Statuses to answer before the real answer, by "METHOD /path". */
    statuses: {} as Record<string, number[]>,
    token: TOKEN,
  };
  const calls: string[] = [];
  const downloads: {
    path: string;
    signature: string | null;
    authorization: string | null;
    traced: boolean;
  }[] = [];
  let signature = 0;

  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(
      JSON.stringify(body).replaceAll("SIG", () => String((signature += 1))),
      {
        status,
        headers: { "content-type": "application/json", ...headers },
      },
    );
  const listOf = (
    key: string,
    items: NotionObject[],
    cursor: string | null | undefined,
    extra: Record<string, unknown> = {},
  ) => {
    const start = Number(cursor ?? 0);
    const next = start + 2 < items.length ? String(start + 2) : null;
    const broken = state.brokenLists[key];
    return json({
      object: "list",
      results: items.slice(start, start + 2),
      ...(broken === "no cursor"
        ? { next_cursor: null, has_more: true }
        : broken === "same cursor"
          ? { next_cursor: "2", has_more: true }
          : { next_cursor: next, has_more: next !== null }),
      ...extra,
    });
  };
  const blocks = () => Object.values(children).flat();
  // Search and queries send a page's title only (2026-12-01).
  const titleOnly = (page: NotionObject) => ({ ...page, properties: { title: page.properties!.title } });

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    if (url.host === "files.example.org") {
      downloads.push({
        path: url.pathname,
        signature: url.searchParams.get("X-Amz-Signature"),
        authorization: headers.get("authorization"),
        traced: !tracing.suppressed,
      });
      const body = files[url.pathname];
      return body === undefined ? new Response("", { status: 404 }) : new Response(body);
    }
    expect(url.host).toBe("api.notion.com");
    expect(headers.get("notion-version")).toBe(NOTION_VERSION);
    const key = `${method} ${url.pathname}`;
    calls.push(`${key}${url.search}`);
    if (headers.get("authorization") !== `Bearer ${state.token}`) {
      return json({ object: "error", status: 401, code: "unauthorized" }, 401);
    }
    const status = state.statuses[key]?.shift();
    if (status)
      return json({ object: "error", status, code: "rate_limited" }, status, { "retry-after": "2" });
    const notFound = () => json({ object: "error", status: 404, code: "object_not_found" }, 404);

    if (key === "POST /v1/search") {
      const body = JSON.parse(String(init?.body)) as { start_cursor?: string; page_size?: number };
      expect(body.page_size).toBe(100);
      const results = state.search.map((id) => dataSources[id] ?? titleOnly(pages[id]!));
      return listOf(key, results, body.start_cursor);
    }
    if (key === "GET /v1/users/me") {
      return json({ object: "user", id: E, type: "bot", name: "Backup", bot: { workspace_name: "Example" } });
    }
    let match = /^\/v1\/pages\/([^/]+)\/properties\/([^/]+)$/.exec(url.pathname);
    if (match) {
      const values = state.properties[`${match[1]}/${match[2]}`];
      const rollup = state.rollups[`${match[1]}/${match[2]}`];
      const last = Number(url.searchParams.get("start_cursor") ?? 0) + 2 >= (values?.length ?? 0);
      return values
        ? listOf(key, values, url.searchParams.get("start_cursor"), {
            type: "property_item",
            property_item: {
              id: match[2],
              next_url: null,
              ...(rollup && {
                type: "rollup",
                rollup: last ? rollup : { type: "incomplete", incomplete: {}, function: rollup.function },
              }),
            },
          })
        : notFound();
    }
    match = /^\/v1\/pages\/([^/]+)$/.exec(url.pathname);
    if (match) {
      const page = pages[match[1]!];
      return page && !state.missing.has(match[1]!) ? json(page) : notFound();
    }
    match = /^\/v1\/blocks\/([^/]+)\/children$/.exec(url.pathname);
    if (match) {
      expect(url.searchParams.get("page_size")).toBe("100");
      const list = children[match[1]!];
      return list && !state.missing.has(match[1]!)
        ? listOf(key, list, url.searchParams.get("start_cursor"))
        : notFound();
    }
    match = /^\/v1\/blocks\/([^/]+)$/.exec(url.pathname);
    if (match) {
      const found = blocks().find((item) => item.id === match![1]);
      return found ? json(found) : notFound();
    }
    match = /^\/v1\/data_sources\/([^/]+)\/query$/.exec(url.pathname);
    if (match && method === "POST") {
      const id = match[1]!;
      const body = JSON.parse(String(init?.body)) as { start_cursor?: string; page_size?: number };
      expect(body.page_size).toBe(100);
      const rows = state.rows[id];
      if (!rows || state.missing.has(id)) return notFound();
      return listOf(
        key,
        rows.map((row) => dataSources[row] ?? titleOnly(pages[row]!)),
        body.start_cursor,
        state.capped.has(id)
          ? { request_status: { type: "incomplete", incomplete_reason: "query_result_limit_reached" } }
          : {},
      );
    }
    match = /^\/v1\/databases\/([^/]+)$/.exec(url.pathname);
    if (match) {
      const list = state.databases[match[1]!];
      return list
        ? json({ object: "database", id: match[1], data_sources: list.map((id) => ({ id, name: "Table" })) })
        : notFound();
    }
    match = /^\/v1\/data_sources\/([^/]+)$/.exec(url.pathname);
    if (match) {
      const found = dataSources[match[1]!];
      return found ? json(found) : notFound();
    }
    return notFound();
  }) as typeof fetch;

  return { state, calls, downloads, fetchImpl };
}

let root: string;
const source = (token = TOKEN) =>
  ({
    id: "11111111-1111-4111-8111-111111111111",
    kind: "notion",
    config: {},
    secrets: { token: encryptSecret(token) },
  }) as unknown as SourceRow;

function outlineOf(
  fake: ReturnType<typeof fakeNotion>,
  options: { sleeps?: number[]; signal?: AbortSignal } = {},
) {
  const lines: string[] = [];
  const outline = notionOutline(source(), {
    signal: options.signal ?? new AbortController().signal,
    log: async (line) => void lines.push(line),
    fetchImpl: fake.fetchImpl,
    sleep: async (ms) => void options.sleeps?.push(ms),
  });
  return { outline, lines };
}

const pathsOf = (listing: Listing) => listing.items.map((item) => item.path).sort();
const itemOf = (listing: Listing, file: string) => listing.items.find((item) => item.path === file)!;
/** A listed file's content: given with the item, or a page read into the spool. */
const contentOf = (listing: Listing, file: string) => {
  const content = itemOf(listing, file).content ?? readFileSync(path.join(spoolDir(source().id), file));
  return JSON.parse(String(content)) as Record<string, unknown>;
};
/** What a snapshot of the listing holds: each path with its version. */
const versionsOf = (listing: Listing) => new Map(listing.items.map((item) => [item.path, item.version]));

const PHOTO = `pages/${A}/files/${IMAGE}-photo 1.png`;

describe("the Notion source", () => {
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "backup-notion-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await removeOutline(source().id);
  });

  it("lists every search page, reads changed pages with their blocks, and lists their files", async () => {
    const fake = fakeNotion();
    const { outline, lines } = outlineOf(fake);
    const listing = await outline.list(new Map());
    expect(listing.errors).toEqual([]);
    expect(listing.warnings).toEqual([]);
    const contract = pathsOf(listing).find((file) => file.includes("/files/property-"))!;
    expect(contract).toMatch(new RegExp(`^pages/${A}/files/property-[0-9a-f]{8}-0-Contract\\.pdf$`));
    expect(pathsOf(listing)).toEqual(
      [
        "index.json",
        `data-sources/${D}/data-source.json`,
        `pages/${A}/page.json`,
        PHOTO,
        contract,
        `pages/${B}/page.json`,
      ].sort(),
    );
    // Search page by page.
    expect(fake.calls.filter((call) => call.startsWith("POST /v1/search"))).toHaveLength(2);
    expect(lines).toEqual(["2 pages (2 changed, 0 unreadable), 1 databases"]);

    // The page with every property, and its blocks with their children; the child page is an item of its own.
    const page = contentOf(listing, `pages/${A}/page.json`) as { page: NotionObject; blocks: NotionObject[] };
    expect(Object.keys(page.page.properties!)).toEqual(["title", "Attachments"]);
    expect(page.blocks.map((item) => item.id)).toEqual([PARAGRAPH, TOGGLE, LINK, CHILD]);
    expect(page.blocks[1]!.children!.map((item) => item.id)).toEqual([IMAGE]);
    expect(page.blocks[3]!.children).toBeUndefined();
    expect(fake.calls).toContain(`GET /v1/blocks/${A}/children?page_size=100&start_cursor=2`);
    expect(fake.calls.filter((call) => call.startsWith(`GET /v1/blocks/${CHILD}/children`))).toHaveLength(1);
    expect(itemOf(listing, `pages/${A}/page.json`).modTime).toEqual(new Date(OLD));

    // Files: only those Notion hosts, versioned by their place in Notion's storage.
    const photo = itemOf(listing, PHOTO);
    expect(photo).toMatchObject({ size: null });
    expect(photo.content).toBeUndefined();
    expect(photo.version).toBe(fileVersion("https://files.example.org/space/f-photo/photo%201.png"));

    // The index: every page and database, sorted, without times.
    expect(contentOf(listing, "index.json")).toEqual({
      notionVersion: NOTION_VERSION,
      items: {
        [A]: {
          type: "page",
          title: "Handbook",
          parent: { type: "workspace", workspace: true },
          url: "https://notion.example.org/Handbook",
        },
        [B]: {
          type: "page",
          title: "Onboarding",
          parent: { type: "page_id", page_id: A },
          url: "https://notion.example.org/Onboarding",
        },
        [D]: {
          type: "data_source",
          title: "Tasks",
          parent: { type: "database_id", database_id: DATABASE },
          url: null,
        },
      },
    });
    expect(Object.keys(contentOf(listing, "index.json").items as object)).toEqual([A, B, D]);
    expect(contentOf(listing, `data-sources/${D}/data-source.json`)).toMatchObject({
      id: D,
      object: "data_source",
    });
    expect(itemOf(listing, `data-sources/${D}/data-source.json`).version).toMatch(/^[0-9a-f]{64}$/);
  });

  it("lists an unchanged page as the last snapshot holds it, without asking Notion", async () => {
    const fake = fakeNotion();
    const first = await outlineOf(fake).outline.list(new Map());
    const previous = versionsOf(first);
    // The photo's download failed last time: the snapshot does not hold it.
    previous.delete(PHOTO);

    fake.calls.length = 0;
    const second = await outlineOf(fake).outline.list(previous);
    // Search and the database's rows only.
    expect(fake.calls.every((call) => call.startsWith("POST "))).toBe(true);
    expect(pathsOf(second)).toEqual(pathsOf(first));
    for (const item of second.items) {
      expect(item.version).toBe(itemOf(first, item.path).version);
      if (item.path.startsWith("pages/")) expect(item.content).toBeUndefined();
    }
    // The index is the same, so it is not saved again.
    expect(itemOf(second, "index.json").version).toBe(itemOf(first, "index.json").version);

    // A page edited since is read again; the others are not.
    fake.state.pages[B]!.last_edited_time = "2026-11-02T08:00:00.000Z";
    fake.calls.length = 0;
    const third = await outlineOf(fake).outline.list(versionsOf(first));
    expect(fake.calls.filter((call) => call.startsWith("GET"))).toEqual([
      `GET /v1/pages/${B}`,
      `GET /v1/blocks/${B}/children?page_size=100`,
    ]);
    expect(itemOf(third, `pages/${B}/page.json`).size).toBeGreaterThan(0);
    expect(itemOf(third, `pages/${A}/page.json`).size).toBeNull();
  });

  it("reads a page edited in the last minutes again next time (Notion rounds edit times)", async () => {
    const fake = fakeNotion();
    const recent = new Date(Math.floor(Date.now() / 60_000) * 60_000).toISOString();
    fake.state.pages[B]!.last_edited_time = recent;
    const first = await outlineOf(fake).outline.list(new Map());
    expect(itemOf(first, `pages/${B}/page.json`).version).toContain(" read ");
    fake.calls.length = 0;
    await outlineOf(fake).outline.list(versionsOf(first));
    expect(fake.calls).toContain(`GET /v1/blocks/${B}/children?page_size=100`);
    expect(fake.calls).not.toContain(`GET /v1/blocks/${A}/children?page_size=100`);
  });

  it("downloads files with a fresh address, without the token, and writes only what it is given", async () => {
    const fake = fakeNotion();
    const { outline } = outlineOf(fake);
    const listing = await outline.list(new Map());
    const contract = listing.items.find((item) => item.path.includes("/files/property-"))!;
    const page = contentOf(listing, `pages/${A}/page.json`) as { blocks: NotionObject[] };
    const image = page.blocks[1]!.children![0]!.image as { file: { url: string } };
    const listedSignature = new URL(image.file.url).searchParams.get("X-Amz-Signature");
    expect(fake.downloads).toEqual([]);
    fake.calls.length = 0;

    expect(await outline.fetch([itemOf(listing, PHOTO), contract], root)).toEqual([]);
    expect(fake.calls).toEqual([`GET /v1/blocks/${IMAGE}`, `GET /v1/pages/${A}`]);
    expect(fake.downloads.map((download) => download.path)).toEqual([
      "/space/f-photo/photo%201.png",
      "/space/f-contract/Contract.pdf",
    ]);
    // The addresses of this fetch, not those of the listing; never the token.
    expect(fake.downloads[0]!.signature).not.toBe(listedSignature);
    for (const download of fake.downloads) expect(download.authorization).toBeNull();
    expect(await readFile(path.join(root, PHOTO), "utf8")).toBe("photo");
    expect(await readFile(path.join(root, contract.path), "utf8")).toBe("contract");
    expect((await readdir(path.join(root, "pages", A, "files"))).sort()).toEqual(
      [path.basename(PHOTO), path.basename(contract.path)].sort(),
    );

    // A file gone from Notion, or one its storage does not hand out, is reported; nothing else is written.
    delete fake.state.files["/space/f-photo/photo%201.png"];
    await rm(path.join(root, "pages"), { recursive: true });
    const gone = { ...contract, path: `pages/${A}/files/${LINK}-a.pdf` };
    expect(await outline.fetch([itemOf(listing, PHOTO), gone], root)).toEqual([
      { path: PHOTO, message: "HTTP 404" },
      { path: gone.path, message: "no longer a file in Notion" },
    ]);
    expect(await readdir(root)).toEqual([]);
  });

  it("reads a page again when its empty copy is missing", async () => {
    const fake = fakeNotion();
    const { outline } = outlineOf(fake);
    const first = await outline.list(new Map());
    const second = await outlineOf(fake).outline.list(versionsOf(first));
    const page = itemOf(second, `pages/${B}/page.json`);
    expect(page.content).toBeUndefined();
    expect(await outline.fetch([page], root)).toEqual([]);
    const written = JSON.parse(await readFile(path.join(root, page.path), "utf8")) as { page: NotionObject };
    expect(written.page.id).toBe(B);
  });

  it("waits as Retry-After says when Notion answers 429", async () => {
    const fake = fakeNotion();
    fake.state.statuses["POST /v1/search"] = [429];
    fake.state.statuses[`GET /v1/blocks/${A}/children`] = [503];
    const sleeps: number[] = [];
    const listing = await outlineOf(fake, { sleeps }).outline.list(new Map());
    expect(listing.errors).toEqual([]);
    expect(sleeps.filter((ms) => ms === 2000)).toHaveLength(2);
    // The first page of search twice (429), then the second page.
    expect(fake.calls.filter((call) => call === "POST /v1/search")).toHaveLength(3);
  });

  it("keeps the folder of a page it cannot read, and goes on with the others", async () => {
    const fake = fakeNotion();
    fake.state.search.push(C);
    fake.state.pages[C] = { ...fake.state.pages[B]!, id: C };
    fake.state.missing.add(C);
    const listing = await outlineOf(fake).outline.list(new Map());
    expect(listing.errors).toEqual([`pages/${C}: Notion does not share this with the integration`]);
    expect(listing.warnings).toEqual([
      "1 page(s) or database(s) could not be read; the snapshot keeps their earlier version, if any",
    ]);
    expect(listing.keep!(`pages/${C}/page.json`)).toBe(true);
    expect(listing.keep!(`pages/${C}/files/${IMAGE}-x.png`)).toBe(true);
    expect(listing.keep!(`pages/${A}/page.json`)).toBe(false);
    expect(pathsOf(listing)).toContain(`pages/${A}/page.json`);
    expect(pathsOf(listing)).not.toContain(`pages/${C}/page.json`);
  });

  it("reads a synced block's original when the copy's children return 404", async () => {
    const fake = fakeNotion();
    const synced = { synced_from: { type: "block_id", block_id: F } };
    fake.state.children[A] = [block(E, "synced_block", synced, true)];
    fake.state.children[F] = [block(TOGGLE, "toggle", { rich_text: [] }, true)];

    const listing = await outlineOf(fake).outline.list(new Map());
    expect(listing.warnings).toEqual([]);
    expect(contentOf(listing, `pages/${A}/page.json`)).toMatchObject({
      blocks: [{ id: E, synced_block: synced, children: [{ id: TOGGLE, children: [{ id: IMAGE }] }] }],
    });
    expect(pathsOf(listing)).toContain(PHOTO);

    // If neither copy nor original can be read, keep the previous page and its files.
    fake.state.pages[A]!.last_edited_time = "2026-11-02T08:00:00.000Z";
    fake.state.missing.add(F);
    const next = await outlineOf(fake).outline.list(versionsOf(listing));
    expect(next.warnings).toHaveLength(1);
    expect(next.keep!(`pages/${A}/page.json`)).toBe(true);
    expect(next.keep!(PHOTO)).toBe(true);
  });

  it("saves no part of a page whose nested blocks cannot be read: it keeps its folder", async () => {
    const fake = fakeNotion();
    const { outline } = outlineOf(fake);
    const first = await outline.list(new Map());
    fake.state.pages[A]!.last_edited_time = "2026-11-02T08:00:00.000Z";
    fake.state.missing.add(TOGGLE);
    const listing = await outlineOf(fake).outline.list(versionsOf(first));
    expect(listing.errors).toEqual([`pages/${A}: Notion does not share this with the integration`]);
    expect(pathsOf(listing).some((file) => file.startsWith(`pages/${A}/`))).toBe(false);
    expect(listing.keep!(`pages/${A}/page.json`)).toBe(true);
    expect(listing.keep!(PHOTO)).toBe(true);
    await expect(stat(path.join(spoolDir(source().id), `pages/${A}`))).rejects.toThrow();

    // Read again for an empty copy that went missing: a failure, nothing written.
    const unchanged = { ...itemOf(first, `pages/${A}/page.json`), content: undefined };
    expect(await outlineOf(fake).outline.fetch([unchanged], root)).toEqual([
      { path: `pages/${A}/page.json`, message: "Notion does not share this with the integration" },
    ]);
    expect(await readdir(root)).toEqual([]);
  });

  it("asks for pages of the last snapshot that search left out; deleted ones leave", async () => {
    const fake = fakeNotion();
    const first = await outlineOf(fake).outline.list(new Map());
    const previous = versionsOf(first);
    previous.set(`pages/${F}/page.json`, JSON.stringify([OLD, []]));
    // Search's index lags: it leaves out B, which still exists.
    fake.state.search = [A, D];
    fake.calls.length = 0;
    const listing = await outlineOf(fake).outline.list(previous);
    expect(fake.calls.filter((call) => call.startsWith("GET"))).toEqual([
      `GET /v1/pages/${B}`,
      `GET /v1/pages/${F}`,
    ]);
    expect(pathsOf(listing)).toContain(`pages/${B}/page.json`);
    expect(pathsOf(listing).some((file) => file.startsWith(`pages/${F}/`))).toBe(false);
    expect(listing.keep!(`pages/${F}/page.json`)).toBe(false);
    expect(listing.errors).toEqual([]);
  });

  it("finds child pages search does not know yet", async () => {
    const fake = fakeNotion();
    fake.state.search = [A];
    const listing = await outlineOf(fake).outline.list(new Map());
    expect(pathsOf(listing)).toContain(`pages/${B}/page.json`);
  });

  it("lists the rows of each database, also those search leaves out; a query that fails keeps them", async () => {
    const fake = fakeNotion();
    const row = (id: string, dataSource: string, text: string): NotionObject => ({
      object: "page",
      id,
      last_edited_time: OLD,
      parent: { type: "data_source_id", data_source_id: dataSource },
      properties: { title: title(text) },
    });
    // A row of the searched database, and an inline database in B with a row: search sends neither.
    fake.state.pages[ROW] = row(ROW, D, "Write the handbook");
    fake.state.pages[C] = row(C, INLINE_SOURCE, "Plan the offsite");
    fake.state.children[ROW] = [];
    fake.state.children[C] = [];
    fake.state.rows[D] = [ROW];
    fake.state.children[B] = [block(INLINE, "child_database", { title: "Offsites" })];
    fake.state.databases[INLINE] = [INLINE_SOURCE];
    fake.state.dataSources[INLINE_SOURCE] = {
      object: "data_source",
      id: INLINE_SOURCE,
      last_edited_time: OLD,
      title: [{ plain_text: "Offsites" }],
      parent: { type: "database_id", database_id: INLINE },
      properties: {},
    };
    fake.state.rows[INLINE_SOURCE] = [C];
    const first = await outlineOf(fake).outline.list(new Map());
    expect(first.errors).toEqual([]);
    expect(pathsOf(first)).toEqual(
      expect.arrayContaining([
        `pages/${ROW}/page.json`,
        `pages/${C}/page.json`,
        `data-sources/${INLINE_SOURCE}/data-source.json`,
      ]),
    );

    // One query fails, the other stops at Notion's limit: errors, and the rows of the last snapshot stay.
    fake.state.missing.add(D);
    fake.state.capped.add(INLINE_SOURCE);
    fake.calls.length = 0;
    const second = await outlineOf(fake).outline.list(versionsOf(first));
    expect(second.errors).toEqual([
      `data-sources/${D}: Notion does not share this with the integration`,
      `data-sources/${INLINE_SOURCE}: Notion lists at most 10,000 of its rows`,
    ]);
    // The rows are listed; the columns stay as the last snapshot holds them.
    expect(second.keep!(`data-sources/${D}/data-source.json`)).toBe(true);
    expect(second.keep!(`data-sources/${INLINE_SOURCE}/data-source.json`)).toBe(true);
    expect(pathsOf(second)).toEqual(pathsOf(first).filter((file) => !file.startsWith("data-sources/")));
    expect(fake.calls).toContain(`GET /v1/pages/${ROW}`);
  });

  it("keeps the last columns of a data source whose query fails, also when they changed", async () => {
    const fake = fakeNotion();
    const file = `data-sources/${D}/data-source.json`;
    const first = await outlineOf(fake).outline.list(new Map());
    fake.state.dataSources[D]!.properties!.Due = { id: "due", type: "date", date: {} };
    fake.state.missing.add(D);
    const second = await outlineOf(fake).outline.list(versionsOf(first));
    expect(second.errors).toEqual([`data-sources/${D}: Notion does not share this with the integration`]);
    expect(pathsOf(second)).not.toContain(file);
    expect(second.keep!(file)).toBe(true);

    fake.state.missing.delete(D);
    const third = await outlineOf(fake).outline.list(versionsOf(first));
    expect(itemOf(third, file).version).not.toBe(itemOf(first, file).version);
  });

  it("reads relations, people and mentions that Notion cuts off at 25 in full", async () => {
    const fake = fakeNotion();
    const id = (prefix: number, index: number) =>
      `${prefix}0000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
    const related = Array.from({ length: 30 }, (_, index) => ({ id: id(3, index) }));
    const people = Array.from({ length: 30 }, (_, index) => ({ object: "user", id: id(4, index) }));
    const mentions = Array.from({ length: 30 }, (_, index) => ({
      type: "mention",
      mention: { type: "page", page: { id: id(5, index) } },
      plain_text: "Page",
    }));
    const item = (property: string, type: string) => (value: unknown) => ({
      object: "property_item",
      id: property,
      type,
      [type]: value,
    });
    Object.assign(fake.state.pages[A]!.properties!, {
      Related: { id: "r%3Ae", type: "relation", relation: related.slice(0, 25), has_more: true },
      Owners: { id: "own", type: "people", people: people.slice(0, 25) },
      Notes: { id: "nt", type: "rich_text", rich_text: mentions.slice(0, 25) },
      Few: { id: "few", type: "people", people: people.slice(0, 2) },
    });
    fake.state.properties[`${A}/r%3Ae`] = related.map(item("r%3Ae", "relation"));
    fake.state.properties[`${A}/own`] = people.map(item("own", "people"));
    fake.state.properties[`${A}/nt`] = mentions.map(item("nt", "rich_text"));
    const listing = await outlineOf(fake).outline.list(new Map());
    expect(listing.errors).toEqual([]);
    const { properties } = (contentOf(listing, `pages/${A}/page.json`) as { page: NotionObject }).page;
    expect(properties!.Related).toEqual({
      id: "r%3Ae",
      type: "relation",
      relation: related,
      has_more: false,
    });
    expect(properties!.Owners).toEqual({ id: "own", type: "people", people });
    expect(properties!.Notes).toEqual({ id: "nt", type: "rich_text", rich_text: mentions });
    expect(fake.calls).toContain(`GET /v1/pages/${A}/properties/r%3Ae?page_size=100&start_cursor=2`);
    expect(fake.calls.some((call) => call.includes("/properties/few"))).toBe(false);
  });

  it("reads the rollups of a page whose relations Notion cut off to their final result", async () => {
    const fake = fakeNotion();
    const related = Array.from({ length: 30 }, (_, index) => ({
      object: "property_item",
      id: "rel",
      type: "relation",
      relation: { id: `30000000-0000-4000-8000-${String(index).padStart(12, "0")}` },
    }));
    const names = ["Plan", "Write", "Review"].map((text) => ({
      object: "property_item",
      id: "nam",
      type: "title",
      title: { plain_text: text },
    }));
    // GET /v1/pages computes the rollups from the first 25 references only.
    Object.assign(fake.state.pages[A]!.properties!, {
      Count: { id: "cnt", type: "rollup", rollup: { type: "number", number: 25, function: "count" } },
      Names: { id: "nam", type: "rollup", rollup: { type: "array", array: [], function: "show_original" } },
      Median: { id: "med", type: "rollup", rollup: { type: "number", number: 4, function: "median" } },
    });
    fake.state.properties[`${A}/cnt`] = related;
    fake.state.rollups[`${A}/cnt`] = { type: "number", number: 30, function: "count" };
    fake.state.properties[`${A}/nam`] = names;
    fake.state.rollups[`${A}/nam`] = { type: "array", array: [], function: "show_original" };
    // Notion cannot page a median: the page's own value stays.
    fake.state.properties[`${A}/med`] = [];
    fake.state.rollups[`${A}/med`] = { type: "unsupported", unsupported: {}, function: "median" };
    // Without a relation cut off, the rollups are taken as they are.
    await outlineOf(fake).outline.list(new Map());
    expect(fake.calls.some((call) => call.includes("/properties/"))).toBe(false);

    fake.state.pages[A]!.properties!.Related = {
      id: "rel",
      type: "relation",
      relation: related.slice(0, 25).map((item) => item.relation),
      has_more: true,
    };
    fake.state.properties[`${A}/rel`] = related;
    const listing = await outlineOf(fake).outline.list(new Map());
    expect(listing.errors).toEqual([]);
    const { properties } = (contentOf(listing, `pages/${A}/page.json`) as { page: NotionObject }).page;
    expect(properties!.Count).toEqual({
      id: "cnt",
      type: "rollup",
      rollup: { type: "number", number: 30, function: "count" },
    });
    expect(properties!.Names).toEqual({
      id: "nam",
      type: "rollup",
      rollup: {
        type: "array",
        array: names.map(({ type, title }) => ({ type, title })),
        function: "show_original",
      },
    });
    expect(properties!.Median).toEqual({
      id: "med",
      type: "rollup",
      rollup: { type: "number", number: 4, function: "median" },
    });
    expect(fake.calls).toContain(`GET /v1/pages/${A}/properties/cnt?page_size=100&start_cursor=28`);

    // A rollup that cannot be read: the page is unreadable and keeps its folder.
    delete fake.state.properties[`${A}/cnt`];
    const failed = await outlineOf(fake).outline.list(new Map());
    expect(failed.errors).toEqual([`pages/${A}: Notion does not share this with the integration`]);
    expect(failed.keep!(`pages/${A}/page.json`)).toBe(true);
  });

  it("asks again for a child page whose first reading failed while its parent stays unchanged", async () => {
    const fake = fakeNotion();
    fake.state.search = [A, D];
    fake.state.statuses[`GET /v1/blocks/${B}/children`] = [403];
    const first = await outlineOf(fake).outline.list(new Map());
    expect(first.errors).toEqual([`pages/${B}: Notion refused: the integration may not read this`]);
    // The parent's version names its child pages and databases.
    expect(JSON.parse(itemOf(first, `pages/${A}/page.json`).version)).toEqual([
      OLD,
      expect.any(Array),
      [B],
      [],
    ]);

    const second = await outlineOf(fake).outline.list(versionsOf(first));
    expect(second.errors).toEqual([]);
    expect(itemOf(second, `pages/${A}/page.json`).size).toBeNull();
    expect(itemOf(second, `pages/${B}/page.json`).size).toBeGreaterThan(0);
  });

  it("versions a database's columns by their content, not by a time or a file's signature", async () => {
    const fake = fakeNotion();
    const file = `data-sources/${D}/data-source.json`;
    fake.state.dataSources[D]!.icon = hosted("f-tasks", "tasks.png");
    const first = await outlineOf(fake).outline.list(new Map());
    const second = await outlineOf(fake).outline.list(versionsOf(first));
    expect(String(itemOf(second, file).content)).not.toBe(String(itemOf(first, file).content));
    expect(itemOf(second, file).version).toBe(itemOf(first, file).version);
    fake.state.dataSources[D]!.properties!.Due = { id: "due", type: "date", date: {} };
    const third = await outlineOf(fake).outline.list(versionsOf(second));
    expect(itemOf(third, file).version).not.toBe(itemOf(first, file).version);
  });

  it("spools the pages it reads beside the copy, moves them in when asked, and removes the spool", async () => {
    const fake = fakeNotion();
    const { outline } = outlineOf(fake);
    const spool = spoolDir(source().id);
    await outline.list(new Map());
    await writeFile(path.join(spool, "left-over"), "x");
    const listing = await outline.list(new Map());
    expect(await readdir(spool)).toEqual(["pages"]);
    const page = itemOf(listing, `pages/${B}/page.json`);
    expect(page.content).toBeUndefined();
    expect(page.size).toBe((await stat(path.join(spool, page.path))).size);

    fake.calls.length = 0;
    expect(await outline.fetch([page], root)).toEqual([]);
    expect(fake.calls).toEqual([]);
    expect(JSON.parse(await readFile(path.join(root, page.path), "utf8"))).toMatchObject({ page: { id: B } });
    await expect(stat(path.join(spool, page.path))).rejects.toThrow();

    // The backup removes the spool once it ends, also when it fails.
    fake.state.token = "ntn_other";
    await expect(
      backupOutline({
        sourceId: source().id,
        repository: { url: "s3:https://storage.example.org/backups" } as Repository,
        source: outline,
        signal: new AbortController().signal,
        log: async () => undefined,
      }),
    ).rejects.toThrow("Notion refused the token");
    await expect(stat(spool)).rejects.toThrow();
  });

  it("backs up a callout's icon that Notion hosts, with a fresh address", async () => {
    const fake = fakeNotion();
    fake.state.children[B] = [
      block(CALLOUT, "callout", { rich_text: [], icon: hosted("f-icon", "warning.png") }),
    ];
    fake.state.files["/space/f-icon/warning.png"] = "icon";
    const { outline } = outlineOf(fake);
    const listing = await outline.list(new Map());
    const icon = `pages/${B}/files/${CALLOUT}-warning.png`;
    expect(pathsOf(listing)).toContain(icon);
    fake.calls.length = 0;
    expect(await outline.fetch([itemOf(listing, icon)], root)).toEqual([]);
    expect(fake.calls).toEqual([`GET /v1/blocks/${CALLOUT}`]);
    expect(await readFile(path.join(root, icon), "utf8")).toBe("icon");
  });

  it("downloads files without a trace span: their signed addresses hold file names", async () => {
    const fake = fakeNotion();
    const { outline } = outlineOf(fake);
    const listing = await outline.list(new Map());
    expect(await outline.fetch([itemOf(listing, PHOTO)], root)).toEqual([]);
    expect(fake.downloads).toMatchObject([{ path: "/space/f-photo/photo%201.png", traced: false }]);
  });

  it("never takes a list that goes on without a new cursor as complete", async () => {
    // Search: the run fails.
    for (const broken of ["no cursor", "same cursor"] as const) {
      const fake = fakeNotion();
      fake.state.brokenLists["POST /v1/search"] = broken;
      await expect(outlineOf(fake).outline.list(new Map())).rejects.toThrow(
        "Notion's list could not be read to its end",
      );
    }
    // A page's blocks: the page cannot be read, and keeps its folder.
    const fake = fakeNotion();
    fake.state.brokenLists[`GET /v1/blocks/${A}/children`] = "no cursor";
    const listing = await outlineOf(fake).outline.list(new Map());
    expect(listing.errors).toEqual([`pages/${A}: Notion's list could not be read to its end`]);
    expect(listing.keep!(`pages/${A}/page.json`)).toBe(true);
  });

  it("fails when Notion refuses the token, and stops when the run is cancelled", async () => {
    const fake = fakeNotion();
    fake.state.token = "ntn_other";
    await expect(outlineOf(fake).outline.list(new Map())).rejects.toThrow("Notion refused the token");

    const cancelled = new AbortController();
    cancelled.abort();
    await expect(
      outlineOf(fakeNotion(), { signal: cancelled.signal }).outline.list(new Map()),
    ).rejects.toThrow();
  });

  it("warns when the integration sees nothing", async () => {
    const fake = fakeNotion();
    fake.state.search = [];
    const listing = await outlineOf(fake).outline.list(new Map());
    expect(pathsOf(listing)).toEqual(["index.json"]);
    expect(listing.warnings).toEqual([
      "Notion shares no pages with the integration: connect it to the pages to back up",
    ]);
  });

  it("fails when the integration no longer sees any page it has saved", async () => {
    const fake = fakeNotion();
    const first = await outlineOf(fake).outline.list(new Map());
    // A database without rows may still be there.
    fake.state.search = [D];
    for (const id of Object.keys(fake.state.pages)) fake.state.missing.add(id);
    const message = "Notion shares no pages with the integration any more";
    await expect(outlineOf(fake).outline.list(versionsOf(first))).rejects.toThrow(message);
    // Nor does a database that cannot be read keep any page.
    fake.state.missing.add(D);
    await expect(outlineOf(fake).outline.list(versionsOf(first))).rejects.toThrow(message);
  });

  it("tests the connection: the integration's name and what it sees", async () => {
    const fake = fakeNotion();
    // One page of search: two results and more to come.
    expect(await testNotion(source(), fake.fetchImpl)).toEqual({
      ok: true,
      message: "Notion answers as Backup in Example. It sees more than 2 pages and databases.",
      items: null,
      bytes: null,
      freeBytes: null,
    });
    fake.state.search = [A];
    expect(await testNotion(source(), fake.fetchImpl)).toMatchObject({
      ok: true,
      message: "Notion answers as Backup in Example. It sees 1 page or database.",
      items: 1,
    });
    fake.state.search = [];
    expect(await testNotion(source(), fake.fetchImpl)).toMatchObject({
      ok: false,
      message:
        "Notion answers as Backup in Example. It sees no pages yet: connect it to the top-level pages of the teamspaces to back up.",
    });
    expect(await testNotion(source("ntn_wrong"), fake.fetchImpl)).toMatchObject({
      ok: false,
      message: "Notion refused the token",
    });
  });

  it("names files safely, by their key and name", () => {
    expect(fileName({ key: IMAGE, name: "a/b:c.png" })).toBe(`${IMAGE}-a b c.png`);
    expect(fileName({ key: "cover", name: "" })).toBe("cover-file");
    expect(Buffer.byteLength(fileName({ key: "icon", name: "ü".repeat(100) }))).toBeLessThanOrEqual(155);
    // A long name keeps its ending, so the file types to skip still see it.
    const long = fileName({ key: IMAGE, name: `${"Recording ".repeat(12)}.MP4` });
    expect(long).toMatch(/^[\w-]+-Recording .*…\.mp4$/);
    expect(long.length - IMAGE.length - 1).toBeLessThanOrEqual(100);
    expect(skipRules({ videos: true })!.file(`pages/1/files/${long}`, null)).toBe(true);
    const types = skipRules({ fileTypes: ["tar.gz", "my_type", "café", "ς"] })!;
    const skips = (name: string) => types.file(`pages/1/files/${fileName({ key: IMAGE, name })}`, null);
    expect(skips(`${"Old site ".repeat(12)}.tar.gz`)).toBe(true);
    expect(skips(`${"x".repeat(120)}.my_type`)).toBe(true);
    expect(skips(`${"x".repeat(120)}.café`)).toBe(true);
    expect(skips(`${"x".repeat(120)}.Σ`)).toBe(true);
    expect(skips(`${"a".repeat(93)}.tarball.gz`)).toBe(false);
    expect(fileName({ key: "env", name: ".env" })).toBe("env-env");
    expect(
      fileName({ key: "k", name: `${"a".repeat(80)}${"😀".repeat(15)}.mp4` }).length,
    ).toBeLessThanOrEqual(102);
    expect(Buffer.byteLength(fileName({ key: "icon", name: `${"ü".repeat(100)}.png` }))).toBeLessThanOrEqual(
      155,
    );
    expect(fileName({ key: "icon", name: `${"ü".repeat(100)}.png` })).toMatch(/\.png$/);
    expect(fileVersion("https://files.example.org/a/b.png?X-Amz-Signature=1")).toBe(
      fileVersion("https://files.example.org/a/b.png?X-Amz-Signature=2"),
    );
  });
});
