import { createHash, randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { copyFile, lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { setTimeout as wait } from "node:timers/promises";
import type { SourceTest } from "@backup/shared/api/sources";
import * as Sentry from "@sentry/node";
import {
  cleanName,
  folderName,
  outlineStateDir,
  type FetchFailure,
  type OutlineItem,
  type OutlineSource,
} from "./outline";
import { sourceSecret, type SourceRow } from "./service";
import { skipOf, skipRules } from "./skip";

/*
 * Notion: the pages and databases an internal integration is connected to.
 * Notion's API has no choice of teamspaces: the integration sees the pages
 * it is connected to and their children, so admins connect it to the
 * top-level pages of the teamspaces to back up.
 *
 * Search (POST /v1/search) lists pages and databases (data sources, in the
 * API's words), but not every page: each data source's rows are queried, and
 * child pages and databases are found in their parent's blocks. A page's
 * last_edited_time tells whether it changed since the last snapshot: only
 * changed pages are read (the page with every property, and its blocks,
 * recursively), and written to a spool beside the copy until the backup asks
 * for them. An unchanged page's files and children are listed as the last
 * snapshot holds them, without asking Notion. Files that Notion hosts are
 * downloaded when the backup asks for them, each with a fresh address
 * (Notion's addresses expire after an hour).
 *
 * Layout of the copy:
 *   index.json                               every page and database: title, parent, address
 *   pages/<page id>/page.json                the page and its blocks (`children` in each block)
 *   pages/<page id>/files/<block id>-<name>  the file of a file, image, video, audio or PDF block, a callout's icon
 *   pages/<page id>/files/cover-<name>, icon-<name>, property-<hash>-<n>-<name>
 *                                            the page's cover, icon and files properties
 *   data-sources/<id>/data-source.json       a database's columns (its rows are pages)
 */

/** The API version this client speaks (header Notion-Version). */
export const NOTION_VERSION = "2026-12-01";
const API = "https://api.notion.com";
/** Notion allows about three requests per second on average. */
const MIN_INTERVAL_MS = 350;
const PAGE_SIZE = 100;
/** Notion rounds edit times down to the minute: a page edited this recently is read again next time. */
const SETTLE_MS = 3 * 60_000;
/** Nested blocks deeper than this make a page unreadable (a guard against loops). */
const MAX_DEPTH = 40;
/** Pages of one list, at most (a guard against loops). */
const MAX_LIST_PAGES = 100_000;
/** GET /v1/pages sends at most this many values of a relation, people, or mentions in a text. */
const PAGE_VALUES = 25;
/** How long a page's file addresses are used in `fetch` before the page is asked for again. */
const PAGE_CACHE_MS = 10 * 60_000;
const ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/;
/** A file's name in a page's `files/` folder starts with its key. */
const FILE_KEY =
  /^([0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}|cover|icon|property-[0-9a-f]{8}-\d+)-/;

export class NotionError extends Error {
  override name = "NotionError";
  constructor(
    message: string,
    /** The HTTP status; null when Notion could not be reached or answered something unexpected. */
    readonly status: number | null = null,
  ) {
    super(message);
  }
}

/** A list or page Notion did not hand out completely: what needs it is unreadable this run. */
export class IncompleteError extends Error {
  override name = "IncompleteError";
}

/** A page, data source, block or user, as Notion sends it. */
export type NotionObject = {
  object: string;
  id: string;
  type?: string;
  last_edited_time?: string;
  in_trash?: boolean;
  archived?: boolean;
  has_children?: boolean;
  parent?: unknown;
  url?: string;
  title?: unknown;
  properties?: Record<string, unknown>;
  children?: NotionObject[];
  [key: string]: unknown;
};

type SearchPage = { results: NotionObject[]; next_cursor: string | null; has_more: boolean };
type ListPage = Partial<SearchPage> & { request_status?: { type?: unknown } };
type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

const defaultSleep: Sleep = (ms, signal) => wait(ms, undefined, signal ? { signal } : undefined);

function errorOf(status: number, body: unknown): NotionError {
  const code = (body as { code?: unknown } | null)?.code;
  if (status === 401) return new NotionError("Notion refused the token", status);
  if (status === 403) return new NotionError("Notion refused: the integration may not read this", status);
  if (status === 404) return new NotionError("Notion does not share this with the integration", status);
  if (status === 429) return new NotionError("Notion's rate limit was reached", status);
  return new NotionError(
    `Notion answered HTTP ${status}${typeof code === "string" && /^[a-z_]{1,40}$/.test(code) ? ` (${code})` : ""}`,
    status,
  );
}

/** A small client: one request at a time, at most about three a second, retries on 429 and 5xx. */
export class NotionClient {
  private last = 0;

  constructor(
    private readonly token: string,
    private readonly options: { signal?: AbortSignal; fetchImpl?: typeof fetch; sleep?: Sleep } = {},
  ) {}

  private sleep(ms: number) {
    return (this.options.sleep ?? defaultSleep)(ms, this.options.signal);
  }

  private async pace() {
    const pause = this.last + MIN_INTERVAL_MS - Date.now();
    if (pause > 0) await this.sleep(pause);
    this.last = Date.now();
  }

  async request<T>(method: "GET" | "POST", pathname: string, body?: unknown): Promise<T> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const signal = this.options.signal;
    for (let attempt = 0; ; attempt += 1) {
      signal?.throwIfAborted();
      await this.pace();
      let response: Response;
      try {
        response = await fetchImpl(`${API}${pathname}`, {
          method,
          headers: {
            authorization: `Bearer ${this.token}`,
            "notion-version": NOTION_VERSION,
            accept: "application/json",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(120_000)])
            : AbortSignal.timeout(120_000),
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        if (attempt >= 4) throw new NotionError("Notion is not reachable");
        await this.sleep(1000 * 2 ** attempt);
        continue;
      }
      if ((response.status === 429 || response.status >= 500) && attempt < 5) {
        await response.body?.cancel();
        const retryAfter = Number(response.headers.get("retry-after"));
        const seconds =
          Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 120) : 2 ** attempt;
        await this.sleep(seconds * 1000);
        continue;
      }
      const data: unknown = await response.json().catch(() => null);
      if (!response.ok) throw errorOf(response.status, data);
      if (data === null || typeof data !== "object")
        throw new NotionError("Notion sent an unexpected answer");
      return data as T;
    }
  }

  /** One page of search results: pages and data sources the integration sees. */
  async search(cursor?: string, pageSize = PAGE_SIZE): Promise<SearchPage> {
    const page = await this.request<Partial<SearchPage>>("POST", "/v1/search", {
      page_size: pageSize,
      ...(cursor ? { start_cursor: cursor } : {}),
    });
    // An answer without the list is an error, never an empty list (which would empty the copy).
    if (!Array.isArray(page.results)) throw new NotionError("Notion sent an unexpected answer to search");
    return { results: page.results, next_cursor: page.next_cursor ?? null, has_more: page.has_more === true };
  }

  /** Every search result, page by page, each once. */
  async searchAll(): Promise<NotionObject[]> {
    const found = new Map<string, NotionObject>();
    await readList(
      (cursor) => this.search(cursor),
      (results) => {
        for (const result of results) if (typeof result?.id === "string") found.set(result.id, result);
      },
    );
    return [...found.values()];
  }

  page(id: string) {
    return this.request<NotionObject>("GET", `/v1/pages/${encodeURIComponent(id)}`);
  }

  database(id: string) {
    return this.request<NotionObject>("GET", `/v1/databases/${encodeURIComponent(id)}`);
  }

  /**
   * A data source's rows (pages; in a wiki also data sources), with their
   * title only. `complete` is false when Notion stopped at its limit
   * (10,000 rows per query).
   */
  async query(id: string): Promise<{ results: NotionObject[]; complete: boolean }> {
    const results: NotionObject[] = [];
    let complete = true;
    await readList(
      async (cursor) => {
        const answer = await this.request<ListPage>(
          "POST",
          `/v1/data_sources/${encodeURIComponent(id)}/query`,
          { page_size: PAGE_SIZE, ...(cursor ? { start_cursor: cursor } : {}) },
        );
        if (answer.request_status?.type === "incomplete") complete = false;
        return answer;
      },
      (page) => results.push(...page),
    );
    return { results, complete };
  }

  /**
   * Every value of a page's relation, people, title, text or rollup property
   * (each value a property item), and the property's `property_item` of the
   * last page (a rollup's final result).
   */
  async propertyItems(pageId: string, propertyId: string): Promise<{ items: NotionObject[]; last: unknown }> {
    // Notion sends property IDs URL-encoded; they go into the path as they are.
    const property = /^[\w%.~-]+$/.test(propertyId) ? propertyId : encodeURIComponent(propertyId);
    const items: NotionObject[] = [];
    let last: unknown = null;
    await readList(
      async (cursor) => {
        const query = new URLSearchParams({ page_size: String(PAGE_SIZE) });
        if (cursor) query.set("start_cursor", cursor);
        const answer = await this.request<ListPage & { property_item?: unknown }>(
          "GET",
          `/v1/pages/${encodeURIComponent(pageId)}/properties/${property}?${query}`,
        );
        last = answer.property_item ?? null;
        return answer;
      },
      (page) => items.push(...page),
    );
    return { items, last };
  }

  block(id: string) {
    return this.request<NotionObject>("GET", `/v1/blocks/${encodeURIComponent(id)}`);
  }

  dataSource(id: string) {
    return this.request<NotionObject>("GET", `/v1/data_sources/${encodeURIComponent(id)}`);
  }

  me() {
    return this.request<NotionObject>("GET", "/v1/users/me");
  }

  /** A block's (or page's) children, all pages of them. */
  async children(id: string): Promise<NotionObject[]> {
    const blocks: NotionObject[] = [];
    await readList(
      (cursor) => {
        const query = new URLSearchParams({ page_size: String(PAGE_SIZE) });
        if (cursor) query.set("start_cursor", cursor);
        return this.request<ListPage>("GET", `/v1/blocks/${encodeURIComponent(id)}/children?${query}`);
      },
      (page) => blocks.push(...page),
    );
    return blocks;
  }
}

/**
 * Reads a list page by page, to its end. A list that says it goes on
 * without a new cursor, or that does not end, throws: it is incomplete.
 */
async function readList(
  read: (cursor: string | undefined) => Promise<ListPage>,
  take: (results: NotionObject[]) => void,
) {
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const answer = await read(cursor);
    if (!Array.isArray(answer.results)) throw new NotionError("Notion sent an unexpected list");
    take(answer.results);
    if (answer.has_more !== true) return;
    const next = answer.next_cursor;
    if (typeof next !== "string" || !next || cursors.has(next)) break;
    cursors.add(next);
    cursor = next;
  }
  throw new IncompleteError("Notion's list could not be read to its end");
}

/* ---------- Pages, blocks and files ---------- */

/** A failure that ends the run: a refused token, Notion out of reach, a bug. */
function isFatal(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof IncompleteError) return false;
  if (!(error instanceof NotionError)) return true;
  return error.status === null || error.status === 401 || error.status === 429;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : "could not be read");

const isGone = (item: NotionObject) => item.in_trash === true || item.archived === true;

/** Blocks with children of their own that are not read as part of the page. */
const SEPARATE = new Set(["child_page", "child_database", "unsupported"]);

/**
 * The children of a block, recursively, each in `children`. Child pages and
 * databases are items of their own. Throws when any of them cannot be read:
 * a page is saved completely or not at all.
 */
async function readTree(client: NotionClient, parent: NotionObject, depth = 0): Promise<NotionObject[]> {
  let blocks: NotionObject[];
  try {
    blocks = await client.children(parent.id);
  } catch (error) {
    // Notion can return 404 for a synced copy even when the original is readable.
    if (parent.type !== "synced_block" || !(error instanceof NotionError) || error.status !== 404)
      throw error;
    const synced = parent.synced_block as { synced_from?: { block_id?: unknown } | null } | undefined;
    const original = synced?.synced_from?.block_id;
    if (typeof original !== "string" || !ID.test(original) || original === parent.id) throw error;
    blocks = await client.children(original);
  }
  for (const block of blocks) {
    if (!block.has_children || SEPARATE.has(block.type ?? "")) continue;
    if (depth >= MAX_DEPTH) throw new IncompleteError("its blocks are nested too deeply");
    block.children = await readTree(client, block, depth + 1);
  }
  return blocks;
}

type PageRead = { page: NotionObject; blocks: NotionObject[] };

/** Whether GET /v1/pages may have left out values of the property (it sends 25 at most). */
function isCutOff(property: unknown): boolean {
  const { type, has_more: hasMore } = (property ?? {}) as { type?: unknown; has_more?: unknown };
  if (typeof type !== "string") return false;
  const values = (property as Record<string, unknown>)[type];
  if (!Array.isArray(values)) return false;
  if (type === "relation") return hasMore === true || values.length >= PAGE_VALUES;
  if (type === "people") return values.length >= PAGE_VALUES;
  if (type === "title" || type === "rich_text") {
    const mentions = values.filter((part) => (part as { type?: unknown } | null)?.type === "mention");
    return mentions.length >= PAGE_VALUES;
  }
  return false;
}

/**
 * Whether GET /v1/pages may have computed the rollup from only some of its
 * references: the page's relations were cut off, or it lists 25 values or more.
 */
function isRollupCutOff(property: unknown, relationsCutOff: boolean): boolean {
  const { type, rollup } = (property ?? {}) as { type?: unknown; rollup?: { array?: unknown } };
  if (type !== "rollup") return false;
  return relationsCutOff || (Array.isArray(rollup?.array) && rollup.array.length >= PAGE_VALUES);
}

/**
 * A rollup's final result from the property endpoint: its calculation, with
 * every value of a list (shaped as in GET /v1/pages), or else `own`.
 */
function rollupResult(last: unknown, items: NotionObject[], own: unknown): unknown {
  const rollup = (last as { rollup?: unknown } | null)?.rollup as { type?: unknown } | null | undefined;
  if (
    !rollup ||
    typeof rollup !== "object" ||
    typeof rollup.type !== "string" ||
    rollup.type === "incomplete"
  ) {
    throw new IncompleteError("Notion did not finish a rollup's calculation");
  }
  // Notion cannot page show_unique, unique and median: keep the page's own (its relation is saved in full).
  if (rollup.type === "unsupported") return own;
  if (rollup.type !== "array") return rollup;
  return { ...rollup, array: items.map(({ object: _object, id: _id, ...value }) => value) };
}

/** Reads the properties GET /v1/pages may have cut off in full, into the page. */
async function completeProperties(client: NotionClient, page: NotionObject) {
  const properties = Object.entries(page.properties ?? {});
  const relationsCutOff = properties.some(
    ([, property]) => (property as { type?: unknown } | null)?.type === "relation" && isCutOff(property),
  );
  for (const [name, property] of properties) {
    const rollup = isRollupCutOff(property, relationsCutOff);
    if (!rollup && !isCutOff(property)) continue;
    const value = property as Record<string, unknown> & { type: string };
    const id = typeof value.id === "string" && value.id ? value.id : name;
    const { items, last } = await client.propertyItems(page.id, id);
    if (rollup) {
      value.rollup = rollupResult(last, items, value.rollup);
      continue;
    }
    value[value.type] = items.map((item) => item[value.type]);
    if ("has_more" in value) value.has_more = false;
  }
}

/** A page with every property (each in full) and its blocks; throws when any part cannot be read. */
async function readPage(client: NotionClient, id: string, page?: NotionObject): Promise<PageRead> {
  const full = page ?? (await client.page(id));
  await completeProperties(client, full);
  const blocks = await readTree(client, full);
  return { page: full, blocks };
}

const pageJson = (read: PageRead) =>
  Buffer.from(JSON.stringify({ page: read.page, blocks: read.blocks }, null, 2));

/** A file Notion hosts: its key in the page, its name, its (expiring) address. */
export type HostedFile = { key: string; name: string; url: string };

/** The address of a Notion-hosted file object (`{type: "file", file: {url}}`); null for external files. */
function hostedUrl(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const file = value as { type?: unknown; file?: { url?: unknown } };
  return file.type === "file" && typeof file.file?.url === "string" ? file.file.url : null;
}

function nameFromUrl(url: string): string | null {
  try {
    const last = new URL(url).pathname.split("/").pop();
    return last ? decodeURIComponent(last) : null;
  } catch {
    return null;
  }
}

const shortHash = (text: string, length = 8) =>
  createHash("sha256").update(text).digest("hex").slice(0, length);

/** The file of a file, image, video, audio or PDF block, or a callout's icon, when Notion hosts it. */
export function blockFile(block: NotionObject): HostedFile | null {
  const value = block.type
    ? (block[block.type] as { name?: unknown; icon?: unknown } | undefined)
    : undefined;
  if (block.type === "callout") {
    const url = hostedUrl(value?.icon);
    return url ? { key: block.id, name: nameFromUrl(url) || "icon", url } : null;
  }
  const url = hostedUrl(value);
  if (!url) return null;
  const name = typeof value?.name === "string" && value.name ? value.name : nameFromUrl(url);
  return { key: block.id, name: name || block.type || "file", url };
}

/** A page's own files that Notion hosts: cover, icon, and the files of its files properties. */
export function pageFiles(page: NotionObject): HostedFile[] {
  const files: HostedFile[] = [];
  for (const key of ["cover", "icon"]) {
    const url = hostedUrl(page[key]);
    if (url) files.push({ key, name: nameFromUrl(url) || key, url });
  }
  for (const property of Object.values(page.properties ?? {})) {
    const { type, id, files: list } = (property ?? {}) as { type?: unknown; id?: unknown; files?: unknown };
    if (type !== "files" || !Array.isArray(list)) continue;
    list.forEach((file: unknown, index) => {
      const url = hostedUrl(file);
      if (!url) return;
      const name = (file as { name?: unknown }).name;
      files.push({
        key: `property-${shortHash(String(id))}-${index}`,
        name: typeof name === "string" && name ? name : nameFromUrl(url) || "file",
        url,
      });
    });
  }
  return files;
}

/** Every Notion-hosted file of a block tree. */
function treeFiles(blocks: NotionObject[], into: HostedFile[] = []): HostedFile[] {
  for (const block of blocks) {
    const file = blockFile(block);
    if (file) into.push(file);
    if (block.children) treeFiles(block.children, into);
  }
  return into;
}

type Children = { pages: string[]; databases: string[] };

/** Child pages and databases of a block tree, by ID: items of their own. */
function childrenOf(blocks: NotionObject[], into: Children = { pages: [], databases: [] }): Children {
  for (const block of blocks) {
    if (block.type === "child_page") into.pages.push(block.id);
    else if (block.type === "child_database") into.databases.push(block.id);
    if (block.children) childrenOf(block.children, into);
  }
  return into;
}

/**
 * The file's name in the page's `files/` folder: its key, then its own name,
 * safe for any file system. A long name is cut short before "…" and its
 * ending (".mp4", ".tar.gz": any file type to skip may name it); "…" keeps
 * the cut from making another type ("a.tar" and ".gz").
 */
export function fileName(file: Pick<HostedFile, "key" | "name">): string {
  const whole = cleanName(file.name).trim();
  let name = folderName(file.name) || "file";
  while (Buffer.byteLength(name) > 150) name = name.slice(0, -1);
  // The longest ending a file type can be (up to 20 characters after the dot), as the types compare
  // it: composed and in lowercase, which stays the same after the cut (a final "Σ" would not).
  const ending = /(?:\.[\p{L}\p{N}_-]+)+$/u.exec(whole.normalize("NFC").toLowerCase().slice(-21))?.[0];
  if (ending && name !== whole) {
    const stem = Array.from(name);
    const cut = () => `${stem.join("").trimEnd()}…${ending}`;
    while (cut().length > 100 || Buffer.byteLength(cut()) > 150) stem.pop();
    name = cut();
  }
  return `${file.key}-${name}`;
}

/** A file's version: its place in Notion's storage, without the signature (a new upload gets a new place). */
export function fileVersion(url: string): string {
  try {
    const address = new URL(url);
    return shortHash(`${address.host}${address.pathname}`, 24);
  } catch {
    return shortHash(url, 24);
  }
}

/** An edit time, marked with the time read when it is too recent to be final (Notion rounds it). */
function editVersion(edited: string, now: number): string {
  return now - Date.parse(edited) >= SETTLE_MS ? edited : `${edited} read ${new Date(now).toISOString()}`;
}

/**
 * A page's version: its edit time, its files with theirs, and its child
 * pages and databases. An unchanged page lists its files and children from
 * this alone; a file whose download failed is listed again with its
 * version, so that the next run downloads it, and a child is asked for
 * again, so that one whose reading failed is read next time.
 */
export function pageVersion(
  edited: string,
  files: [string, string][],
  children: Children,
  now: number,
): string {
  return JSON.stringify([editVersion(edited, now), files, children.pages, children.databases]);
}

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((part) => typeof part === "string");

function readPageVersion(
  version: string | undefined,
): { edited: string; files: [string, string][]; children: Children } | null {
  if (!version) return null;
  try {
    const [edited, files, pages, databases] = JSON.parse(version) as unknown[];
    if (typeof edited !== "string" || !Array.isArray(files) || !isStrings(pages) || !isStrings(databases)) {
      return null;
    }
    if (!files.every((file) => isStrings(file) && file.length === 2)) return null;
    return { edited, files: files as [string, string][], children: { pages, databases } };
  } catch {
    return null;
  }
}

/** The version of content that holds Notion-hosted files: its SHA-256, with each file's place for its signed address. */
function contentVersion(value: unknown): string {
  const stable = JSON.stringify(value, (_key, field: unknown) => {
    const url = hostedUrl(field);
    return url ? { ...(field as object), file: { url: fileVersion(url) } } : field;
  });
  return createHash("sha256").update(stable).digest("hex");
}

function plainText(value: unknown): string {
  return Array.isArray(value)
    ? value.map((part) => String((part as { plain_text?: unknown })?.plain_text ?? "")).join("")
    : "";
}

/** A page's or data source's title. */
function titleOf(item: NotionObject): string {
  if (item.object !== "page") return plainText(item.title);
  for (const property of Object.values(item.properties ?? {})) {
    const value = property as { type?: unknown; title?: unknown } | null;
    if (value?.type === "title") return plainText(value.title);
  }
  return "";
}

type IndexEntry = { type: string; title: string; parent: unknown; url: string | null };

const indexEntry = (item: NotionObject): IndexEntry => ({
  type: item.object,
  title: titleOf(item),
  parent: item.parent ?? null,
  url: typeof item.url === "string" ? item.url : null,
});

/** index.json: every page and data source by ID, sorted, without times (an unchanged index is not saved again). */
function indexFile(entries: Map<string, IndexEntry>): OutlineItem {
  const sorted = Object.fromEntries([...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const content = Buffer.from(JSON.stringify({ notionVersion: NOTION_VERSION, items: sorted }, null, 2));
  return {
    path: "index.json",
    version: createHash("sha256").update(content).digest("hex"),
    size: content.length,
    modTime: null,
    content,
  };
}

const timeOf = (edited: string | undefined) => {
  const time = edited ? Date.parse(edited) : Number.NaN;
  return Number.isFinite(time) ? new Date(time) : null;
};

/** Writes a file under a temporary name first, then renames it: completely or not at all. */
async function writeAtomically(target: string, write: (temporary: string) => Promise<void>) {
  const temporary = `${target}.${randomBytes(4).toString("hex")}.download`;
  await mkdir(path.dirname(target), { recursive: true });
  try {
    await write(temporary);
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/* ---------- The source ---------- */

function clientOf(
  source: SourceRow,
  options: { signal?: AbortSignal; fetchImpl?: typeof fetch; sleep?: Sleep },
) {
  return new NotionClient(sourceSecret(source, "token"), options);
}

export async function testNotion(source: SourceRow, fetchImpl?: typeof fetch): Promise<SourceTest> {
  try {
    const client = clientOf(source, { signal: AbortSignal.timeout(120_000), fetchImpl });
    const me = await client.me();
    const bot = me.bot as { workspace_name?: unknown } | undefined;
    const name = typeof me.name === "string" && me.name ? me.name : "the integration";
    const workspace = typeof bot?.workspace_name === "string" ? bot.workspace_name : null;
    const found = await client.search();
    const seen = found.results.filter((item) => !isGone(item)).length;
    const who = `Notion answers as ${name}${workspace ? ` in ${workspace}` : ""}.`;
    if (seen === 0) {
      return {
        ok: false,
        message: `${who} It sees no pages yet: connect it to the top-level pages of the teamspaces to back up.`,
        items: 0,
        bytes: null,
        freeBytes: null,
      };
    }
    return {
      ok: true,
      message: found.has_more
        ? `${who} It sees more than ${seen} pages and databases.`
        : `${who} It sees ${seen} ${seen === 1 ? "page or database" : "pages and databases"}.`,
      items: found.has_more ? null : seen,
      bytes: null,
      freeBytes: null,
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "Notion could not be reached",
      items: null,
      bytes: null,
      freeBytes: null,
    };
  }
}

/** Where `list` writes the pages it read for `fetch`: beside the copy, never in it. */
export const spoolDir = (sourceId: string) => path.join(outlineStateDir(sourceId), "spool");

/** Moves a file of the spool into the copy; false when the spool does not hold it. */
async function moveFromSpool(from: string, target: string): Promise<boolean> {
  if (!(await lstat(from).catch(() => null))?.isFile()) return false;
  await mkdir(path.dirname(target), { recursive: true });
  try {
    await rename(from, target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
  }
  // The spool is on another file system: a copy under a temporary name first.
  await writeAtomically(target, (temporary) => copyFile(from, temporary));
  await rm(from, { force: true });
  return true;
}

type Task = { kind: "page" | "database" | "data_source"; id: string; found: NotionObject | null };

/**
 * The source for the backup: search, the rows of each data source and the
 * children of each page list what the integration sees; changed pages are
 * read while listing (into the spool), their files downloaded when the
 * backup asks for them. Throws when search fails or the token is refused.
 */
export function notionOutline(
  source: SourceRow,
  options: {
    signal: AbortSignal;
    log: (line: string) => Promise<void>;
    fetchImpl?: typeof fetch;
    sleep?: Sleep;
  },
): OutlineSource {
  const { signal } = options;
  const client = clientOf(source, { signal, fetchImpl: options.fetchImpl, sleep: options.sleep });
  const fetchImpl = options.fetchImpl ?? fetch;
  const spool = spoolDir(source.id);

  return {
    unknownSize: 5_000_000,
    // Only the files Notion hosts, by type: the pages and databases always stay.
    skip: skipRules(skipOf(source.config), (item) => /^pages\/[^/]+\/files\/[^/]+$/.test(item)),

    async list(previous) {
      await rm(spool, { recursive: true, force: true });
      await mkdir(spool, { recursive: true });
      const errors: string[] = [];
      const warnings: string[] = [];

      // What the last snapshot holds: each page's version, and the data sources.
      const before = new Map<string, string>();
      const sourcesBefore = new Set<string>();
      for (const [file, version] of previous) {
        const page = /^pages\/([^/]+)\/page\.json$/.exec(file);
        if (page) before.set(page[1]!, version);
        const dataSource = /^data-sources\/([^/]+)\/data-source\.json$/.exec(file);
        if (dataSource) sourcesBefore.add(dataSource[1]!);
      }

      const items: OutlineItem[] = [];
      const index = new Map<string, IndexEntry>();
      /** Folders whose state is unknown (their reading failed): they stay as they are. */
      const unknown = new Set<string>();
      let listed = 0;
      let changed = 0;
      let unreadable = 0;
      let databases = 0;
      const failed = (folder: string, error: unknown) => {
        if (isFatal(error, signal)) throw error;
        unknown.add(folder);
        unreadable += 1;
        if (unreadable <= 100) errors.push(`${folder}: ${messageOf(error)}`.slice(0, 500));
      };

      // What to list, each once: a page or data source with what search or a query sent (null:
      // asked for by ID), a database to find its data sources.
      const tasks: Task[] = [];
      const queued = new Set<string>();
      const enqueue = (kind: Task["kind"], id: string, found: NotionObject | null = null) => {
        if (queued.has(`${kind}:${id}`) || !ID.test(id)) return;
        queued.add(`${kind}:${id}`);
        tasks.push({ kind, id, found });
      };

      const listPage = async (id: string, found: NotionObject | null) => {
        const folder = `pages/${id}`;
        let page = found;
        if (!page) {
          try {
            page = await client.page(id);
          } catch (error) {
            // Deleted, or no longer shared with the integration: it leaves the copy.
            if (error instanceof NotionError && error.status === 404) return;
            throw error;
          }
          if (isGone(page)) return;
        }
        index.set(id, indexEntry(page));
        listed += 1;
        const edited = page.last_edited_time ?? "";
        const last = readPageVersion(before.get(id));
        if (last && edited && last.edited === edited) {
          // Unchanged: its files and children as the last snapshot lists them, without asking Notion.
          items.push({
            path: `${folder}/page.json`,
            version: before.get(id)!,
            size: null,
            modTime: timeOf(edited),
          });
          for (const [name, version] of last.files) {
            items.push({ path: `${folder}/files/${name}`, version, size: null, modTime: null });
          }
          for (const child of last.children.pages) enqueue("page", child);
          for (const child of last.children.databases) enqueue("database", child);
          return;
        }
        // The time it is read from: an edit after it within the same minute keeps the edit time.
        const reading = Date.now();
        const read = await readPage(client, id, found ? undefined : page);
        changed += 1;
        const children = childrenOf(read.blocks);
        for (const child of children.pages) enqueue("page", child);
        for (const child of children.databases) enqueue("database", child);
        const files = new Map<string, string>();
        for (const file of [...pageFiles(read.page), ...treeFiles(read.blocks)]) {
          files.set(fileName(file), fileVersion(file.url));
        }
        const fileList = [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        // Into the spool, not memory: `fetch` moves it into the copy.
        const content = pageJson(read);
        const spooled = path.join(spool, folder, "page.json");
        await mkdir(path.dirname(spooled), { recursive: true });
        await writeFile(spooled, content);
        items.push({
          path: `${folder}/page.json`,
          version: pageVersion(read.page.last_edited_time ?? edited, fileList, children, reading),
          size: content.length,
          modTime: timeOf(read.page.last_edited_time ?? edited),
        });
        for (const [name, version] of fileList) {
          items.push({ path: `${folder}/files/${name}`, version, size: null, modTime: null });
        }
      };

      /** A database (a child_database block): its data sources. */
      const listDatabase = async (id: string) => {
        let database: NotionObject;
        try {
          database = await client.database(id);
        } catch (error) {
          if (error instanceof NotionError && error.status === 404) return;
          throw error;
        }
        if (isGone(database)) return;
        if (!Array.isArray(database.data_sources))
          throw new NotionError("Notion sent an unexpected database");
        for (const dataSource of database.data_sources as unknown[]) {
          const dataSourceId = (dataSource as { id?: unknown } | null)?.id;
          if (typeof dataSourceId === "string") enqueue("data_source", dataSourceId);
        }
      };

      /** A data source: its columns, and its rows (pages) from a query. */
      const listDataSource = async (id: string, found: NotionObject | null) => {
        let dataSource = found;
        if (!dataSource) {
          try {
            dataSource = await client.dataSource(id);
          } catch (error) {
            if (error instanceof NotionError && error.status === 404) return;
            throw error;
          }
          if (isGone(dataSource)) return;
        }
        index.set(id, indexEntry(dataSource));
        databases += 1;
        const rows = await client.query(id);
        for (const row of rows.results) {
          if (typeof row?.id !== "string" || isGone(row)) continue;
          if (row.object === "page") enqueue("page", row.id, row);
          else if (row.object === "data_source") enqueue("data_source", row.id);
        }
        // Rows of the last snapshot past the limit are asked for by ID; new ones are missed.
        if (!rows.complete) throw new IncompleteError("Notion lists at most 10,000 of its rows");
        // The columns only with all the rows: otherwise the last snapshot's stay (`keep`).
        const content = Buffer.from(JSON.stringify(dataSource, null, 2));
        items.push({
          path: `data-sources/${id}/data-source.json`,
          version: contentVersion(dataSource),
          size: content.length,
          modTime: timeOf(dataSource.last_edited_time),
          content,
        });
      };

      // Search does not list every page: data sources' rows and pages' children are listed too.
      for (const result of await client.searchAll()) {
        if (typeof result.id !== "string" || isGone(result)) continue;
        if (result.object === "page") enqueue("page", result.id, result);
        else if (result.object === "data_source") enqueue("data_source", result.id, result);
        else if (result.object === "database") enqueue("database", result.id);
      }
      for (const id of sourcesBefore) enqueue("data_source", id);
      let leftovers = false;
      for (let next = 0; ; next += 1) {
        if (next === tasks.length && !leftovers) {
          // Pages of the last snapshot that nothing listed (search lags, a query failed): asked for by ID.
          leftovers = true;
          for (const id of before.keys()) enqueue("page", id);
        }
        if (next === tasks.length) break;
        signal.throwIfAborted();
        const { kind, id, found } = tasks[next]!;
        try {
          if (kind === "page") await listPage(id, found);
          else if (kind === "database") await listDatabase(id);
          else await listDataSource(id, found);
        } catch (error) {
          failed(
            `${kind === "page" ? "pages" : kind === "database" ? "databases" : "data-sources"}/${id}`,
            error,
          );
        }
      }
      items.push(indexFile(index));

      await options.log(
        `${listed} pages (${changed} changed, ${unreadable} unreadable), ${databases} databases`,
      );
      const keepsPage = [...before.keys()].some((id) => unknown.has(`pages/${id}`));
      if (listed === 0 && !keepsPage && before.size > 0) {
        // Saved as the newest snapshot, an empty copy would outlive the full ones.
        throw new NotionError(
          "Notion shares no pages with the integration any more: connect it to the pages to back up again",
        );
      }
      if (index.size === 0) {
        warnings.push("Notion shares no pages with the integration: connect it to the pages to back up");
      }
      if (unreadable > 0) {
        warnings.push(
          `${unreadable} page(s) or database(s) could not be read; the snapshot keeps their earlier version, if any`,
        );
      }
      return {
        items,
        warnings,
        errors,
        keep: (file) => unknown.has(file.split("/").slice(0, 2).join("/")),
      };
    },

    async fetch(batch, root) {
      const failures: FetchFailure[] = [];
      const pageCache = new Map<string, { page: NotionObject; at: number }>();
      const pageOf = async (id: string) => {
        const cached = pageCache.get(id);
        if (cached && Date.now() - cached.at < PAGE_CACHE_MS) return cached.page;
        const page = await client.page(id);
        pageCache.set(id, { page, at: Date.now() });
        return page;
      };
      for (const item of batch) {
        signal.throwIfAborted();
        const target = path.join(root, item.path);
        try {
          const match = /^pages\/([^/]+)\/(?:page\.json|files\/([^/]+))$/.exec(item.path);
          if (!match || !ID.test(match[1]!)) {
            failures.push({ path: item.path, message: "not a file of Notion" });
            continue;
          }
          const pageId = match[1]!;
          const name = match[2];
          if (name === undefined) {
            // The page as the listing read it.
            if (await moveFromSpool(path.join(spool, item.path), target)) continue;
            // A page the last snapshot holds, whose empty copy went missing: read it again, completely.
            const read = await readPage(client, pageId);
            await writeAtomically(target, (temporary) => writeFile(temporary, pageJson(read)));
            continue;
          }
          const key = FILE_KEY.exec(name)?.[1];
          if (!key) {
            failures.push({ path: item.path, message: "not a file of Notion" });
            continue;
          }
          // A fresh address: Notion's expire after an hour.
          let file: HostedFile | null;
          if (key === "cover" || key === "icon" || key.startsWith("property-")) {
            file = pageFiles(await pageOf(pageId)).find((candidate) => candidate.key === key) ?? null;
          } else {
            file = blockFile(await client.block(key));
          }
          if (!file) {
            failures.push({ path: item.path, message: "no longer a file in Notion" });
            continue;
          }
          failures.push(...(await download(file.url, target, item.path)));
        } catch (error) {
          if (isFatal(error, signal)) throw error;
          failures.push({ path: item.path, message: messageOf(error) });
        }
      }
      return failures;
    },

    async close() {
      await rm(spool, { recursive: true, force: true });
    },
  };

  /** Downloads a file from Notion's storage: a signed address, without the token. */
  async function download(url: string, target: string, item: string): Promise<FetchFailure[]> {
    if (!url.startsWith("https://")) return [{ path: item, message: "not a file Notion hosts" }];
    let response: Response;
    try {
      // The signed address holds the file's name: no trace span (Sentry) records it.
      response = await Sentry.suppressTracing(() =>
        fetchImpl(url, {
          redirect: "follow",
          signal: AbortSignal.any([signal, AbortSignal.timeout(60 * 60_000)]),
        }),
      );
    } catch (error) {
      if (signal.aborted) throw error;
      return [{ path: item, message: "the download broke off" }];
    }
    if (!response.ok) {
      await response.body?.cancel();
      return [{ path: item, message: `HTTP ${response.status}` }];
    }
    try {
      await writeAtomically(target, async (temporary) => {
        if (!response.body) await writeFile(temporary, "");
        else
          await pipeline(
            Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>),
            createWriteStream(temporary),
          );
      });
    } catch (error) {
      if (signal.aborted) throw error;
      return [{ path: item, message: "the download broke off" }];
    }
    return [];
  }
}
