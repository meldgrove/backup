import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdir, open, rename, rm, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { SourceTest } from "@backup/shared/api/sources";
import { AppError } from "../http/errors";
import { outlineStateDir, type FetchFailure, type OutlineItem, type OutlineSource } from "./outline";
import { sourceSecret, type SourceRow } from "./service";

/*
 * HubSpot: the CRM's records with every property, their associations, the
 * owners, the pipelines and the property definitions, read with a service
 * key (or a legacy private app's token; read scopes only). Records are
 * listed by ID (CRM v3 list, which has no limit of results, unlike search)
 * and read in batches with all properties, also the sensitive ones the key
 * may read; associations come from the v4 batch read.
 *
 * Nothing incomplete counts as complete: a batch answer must account for
 * every record asked for (or say it was not found), else the object or the
 * association pair fails, and the snapshot keeps its earlier files.
 *
 * Large accounts hold hundreds of thousands of records, so the export never
 * stays in memory: while listing, records are written, sorted by ID, into
 * files of at most 5,000 records in a spool beside the copy (never in it),
 * each with its hash as version. The backup then asks only for files that
 * changed, and `fetch` moves them into the copy. A file ends after a record
 * whose ID's hash says so: a record added or removed changes one file, not
 * every file after it.
 *
 * Layout of the copy:
 *   export.json                         when, which account, how much
 *   owners.json                         the users who own records, also deactivated ones
 *   pipelines/deals.json, pipelines/tickets.json
 *   properties/<object>.json            each object's property definitions
 *   <object>/records-<first ID>.ndjson  records from that ID on, one JSON per line
 *   associations/<from>-<to>/from-<first ID>.ndjson
 *                                       each record's associated records, with their labels
 *   associations/<from>-<to>/labels.json
 *                                       the pair's association types and labels, both directions
 *   segments/<list ID>/                 definition.json and members-<first record ID>.ndjson
 *   marketing-events/<event ID>/        event.json and participants-<first row>.ndjson
 */

const BASE_URL = "https://api.hubapi.com";
/** Records with pages of their own in HubSpot. */
const RECORD_TYPES = ["contacts", "companies", "deals", "tickets"] as const;
/** Activities (engagements) on the records' timelines. */
const ACTIVITY_TYPES = ["calls", "emails", "meetings", "notes", "tasks"] as const;
const OBJECT_TYPES = [...RECORD_TYPES, ...ACTIVITY_TYPES];
type ObjectType = (typeof OBJECT_TYPES)[number];
type RecordType = (typeof RECORD_TYPES)[number];
const PIPELINE_TYPES = ["deals", "tickets"] as const;

/**
 * The associations, each pair read once, from the record side: the records
 * among themselves (also e.g. parent and child companies), and each record
 * type with each activity.
 */
export const ASSOCIATION_PAIRS: [RecordType, ObjectType][] = [
  ...RECORD_TYPES.flatMap((from, index) =>
    RECORD_TYPES.slice(index).map((to): [RecordType, ObjectType] => [from, to]),
  ),
  ...RECORD_TYPES.flatMap((from) => ACTIVITY_TYPES.map((to): [RecordType, ObjectType] => [from, to])),
];

/** Records per list page and per batch read: HubSpot's maximum. */
const PAGE_SIZE = 100;
/** Inputs per association batch read: HubSpot's documented limit. */
const ASSOCIATION_BATCH = 1000;
/** Requests at the same time, at most. */
const CONCURRENCY = 3;
/** About 9 requests a second, at most: below 100 per 10 seconds, the smallest limit of a service key. */
const MIN_INTERVAL_MS = 110;
/** The tiers of properties HubSpot lists only when asked for them. */
const SENSITIVE_TIERS = [
  { tier: "sensitive", label: "sensitive" },
  { tier: "highly_sensitive", label: "highly sensitive" },
] as const;
const CHUNK_RECORDS = 5000;
/** Lines written to a spool file at once. */
const FLUSH_BYTES = 1 << 20;

/** HubSpot refused or failed; `upstream` is HubSpot's HTTP status, when it answered. */
export class HubSpotError extends AppError {
  constructor(
    message: string,
    readonly upstream: number | null = null,
  ) {
    super(502, "hubspot_failed", message);
    this.name = "HubSpotError";
  }
}

/** A failure of one list: the run goes on without it. A refused token, the daily limit or anything else ends the run. */
const isPartial = (error: unknown) =>
  error instanceof HubSpotError && error.upstream !== 401 && error.upstream !== 429;

type ClientOptions = {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** Waits that long; tests pass one that returns at once. */
  delay?: (ms: number) => Promise<void>;
  /** The time in milliseconds; tests pass a clock of their own. */
  now?: () => number;
  minIntervalMs?: number;
};

type RawRecord = {
  id?: unknown;
  properties?: Record<string, unknown> | null;
  createdAt?: unknown;
  updatedAt?: unknown;
};
type AssociationTarget = {
  toObjectId?: unknown;
  associationTypes?: { category?: unknown; typeId?: unknown; label?: unknown }[];
};
type Associations = { from: string; to: AssociationTarget[] };
type Paged = { results?: unknown; paging?: { next?: { after?: unknown } }; total?: unknown };
type Segment = { listId?: unknown; additionalProperties?: unknown };
type SegmentDefinition = Segment & { name?: unknown; objectTypeId?: unknown; processingType?: unknown };
/** A segment or event. Read its details and rows separately so a failure stays local to this ID. */
type Group = {
  id: string;
  details: () => Promise<unknown>;
  rows: AsyncIterable<{ key: string; row: unknown }>;
};
type MarketingEvent = { objectId?: unknown; eventName?: unknown };
type Participation = {
  associations?: { contact?: { contactId?: unknown }; marketingEvent?: { marketingEventId?: unknown } };
  properties?: { attendanceState?: unknown };
};
/** A batch answer: its body, and whether HubSpot answered 207 (some inputs failed). */
type BatchAnswer = { body: { status?: unknown; errors?: unknown } & Paged; multiStatus: boolean };
/** An object's property definitions, and the names of each sensitive tier. */
type Properties = { definitions: { name: string }[]; tiers: Map<string, string[]> };

const numeric = (a: { id?: unknown }, b: { id?: unknown }) => Number(a.id) - Number(b.id);
const byText = (a: unknown, b: unknown) => (String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0);

/** A list's items; an answer without the list is an error, never an empty list (which would empty the copy). */
function resultsOf<T>(body: unknown, what: string): T[] {
  const results = (body as Paged | null)?.results;
  if (!Array.isArray(results)) throw new HubSpotError(`HubSpot sent an unexpected answer to ${what}`);
  return results as T[];
}

function nextAfter(body: unknown): string | null {
  const after = (body as Paged | null)?.paging?.next?.after;
  return typeof after === "string" && after !== "" ? after : typeof after === "number" ? String(after) : null;
}

/** Keys of an error's context that list record IDs. */
const ID_KEYS = /^(ids?|(from)?ObjectIds?)$/i;

/**
 * The IDs a batch answer says HubSpot did not find (deleted, or without
 * associations): only errors of the category OBJECT_NOT_FOUND whose context
 * names IDs that were asked for. Any other error, a 207 without errors, or a
 * batch that did not complete makes the answer incomplete.
 */
function notFoundIds(answer: BatchAnswer, asked: Set<string>, what: string): Set<string> {
  const incomplete = new HubSpotError(`HubSpot could not ${what} completely`);
  const { status, errors } = answer.body;
  if (status !== "COMPLETE") throw incomplete;
  if (errors !== undefined && !Array.isArray(errors)) throw incomplete;
  if (answer.multiStatus && (!errors || errors.length === 0)) throw incomplete;
  const missing = new Set<string>();
  for (const error of errors ?? []) {
    const { category, context } = (error ?? {}) as { category?: unknown; context?: unknown };
    if (category !== "OBJECT_NOT_FOUND" || !context || typeof context !== "object") throw incomplete;
    const ids = Object.entries(context)
      .filter(([key, value]) => ID_KEYS.test(key) && Array.isArray(value))
      .flatMap(([, value]) => value as unknown[])
      .map(String);
    if (ids.length === 0 || ids.some((id) => !asked.has(id))) throw incomplete;
    for (const id of ids) missing.add(id);
  }
  return missing;
}

/** The scopes a 403 names (HubSpot's MISSING_SCOPES answer): names only, nothing else of the answer. */
export function missingScopes(body: unknown): string[] {
  const scopes = new Set<string>();
  const errors = (body as { errors?: unknown } | null)?.errors;
  for (const error of Array.isArray(errors) ? errors : []) {
    const context = (error as { context?: unknown } | null)?.context;
    if (!context || typeof context !== "object") continue;
    for (const [key, value] of Object.entries(context)) {
      if (!/scopes/i.test(key) || !Array.isArray(value)) continue;
      for (const scope of value)
        if (typeof scope === "string" && /^[\w.-]{1,80}$/.test(scope)) scopes.add(scope);
    }
  }
  return [...scopes].slice(0, 5);
}

/** Seconds of a Retry-After header, as milliseconds (at most 2 minutes); null without one. */
function retryAfterMs(response: Response): number | null {
  const seconds = Number(response.headers.get("retry-after"));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 120) * 1000 : null;
}

/** A small client: a few requests at a time, paced, waiting and trying again on 429 and 5xx. */
export class HubSpotClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly delay: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly minInterval: number;
  private nextStart = 0;
  /** No request starts before this: a 429 holds back every request, also those already waiting. */
  private cooldownUntil = 0;
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly token: string,
    private readonly signal: AbortSignal,
    options: ClientOptions = {},
  ) {
    this.baseUrl = (options.baseUrl ?? BASE_URL).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.delay = options.delay ?? ((ms) => sleep(ms, undefined, { signal }));
    this.now = options.now ?? Date.now;
    this.minInterval = options.minIntervalMs ?? MIN_INTERVAL_MS;
  }

  private async acquire() {
    if (this.active < CONCURRENCY) {
      this.active += 1;
      return;
    }
    // The request that ends hands its place on.
    await new Promise<void>((resolve) => this.waiting.push(resolve));
  }

  private release() {
    const next = this.waiting.shift();
    if (next) next();
    else this.active -= 1;
  }

  /**
   * Waits for the request's turn: requests start `minInterval` apart, and
   * not before a 429's wait ended. Returns the end of the 429's wait it
   * waited for.
   */
  private async pace(): Promise<number> {
    const cooldown = this.cooldownUntil;
    const now = this.now();
    const start = Math.max(now, this.nextStart, cooldown);
    this.nextStart = start + this.minInterval;
    if (start > now) await this.delay(start - now);
    return cooldown;
  }

  private async send(file: string, init: RequestInit = {}): Promise<Response> {
    for (let attempt = 0; ; attempt += 1) {
      this.signal.throwIfAborted();
      let response: Response | null = null;
      let failure: unknown = null;
      await this.acquire();
      try {
        // A 429 that came while the request waited makes it wait again; looked for right before it is sent.
        while ((await this.pace()) !== this.cooldownUntil);
        response = await this.fetchImpl(`${this.baseUrl}${file}`, {
          ...init,
          headers: {
            authorization: `Bearer ${this.token}`,
            accept: "application/json",
            ...(init.body ? { "content-type": "application/json" } : {}),
          },
          signal: AbortSignal.any([this.signal, AbortSignal.timeout(120_000)]),
        });
      } catch (error) {
        failure = error;
      } finally {
        this.release();
      }
      if (!response) {
        if (this.signal.aborted) throw failure;
        if (attempt >= 4) throw new HubSpotError("HubSpot is not reachable");
        await this.delay(1000 * 2 ** attempt);
        continue;
      }
      if (response.status === 429) {
        // Every request waits, from the headers on (the body may be slow): HubSpot counts them together.
        this.cooldownUntil = Math.max(this.cooldownUntil, this.now() + (retryAfterMs(response) ?? 10_000));
        const body = (await response.json().catch(() => null)) as { policyName?: unknown } | null;
        if (/daily/i.test(String(body?.policyName ?? ""))) {
          throw new HubSpotError("HubSpot's daily API limit is used up; the next backup tries again", 429);
        }
        if (attempt >= 8)
          throw new HubSpotError("HubSpot kept answering that there are too many requests", 429);
        continue;
      }
      if (response.status >= 500 && attempt < 5) {
        await response.body?.cancel();
        await this.delay(1000 * 2 ** attempt);
        continue;
      }
      return response;
    }
  }

  async json<T>(file: string, what: string, init?: RequestInit): Promise<T> {
    return (await this.answer(file, what, init)).body as T;
  }

  /** A batch request: the answer's body, and whether HubSpot answered 207. */
  private async batch(file: string, what: string, payload: unknown): Promise<BatchAnswer> {
    const { body, status } = await this.answer(file, what, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    if (!body || typeof body !== "object")
      throw new HubSpotError(`HubSpot sent an unexpected answer to ${what}`);
    return { body: body as BatchAnswer["body"], multiStatus: status === 207 };
  }

  private async answer(
    file: string,
    what: string,
    init?: RequestInit,
  ): Promise<{ body: unknown; status: number }> {
    const response = await this.send(file, init);
    if (!response.ok) {
      const body: unknown = await response.json().catch(() => null);
      if (response.status === 401) throw new HubSpotError("HubSpot refused the access token", 401);
      if (response.status === 403) {
        const scopes = missingScopes(body);
        throw new HubSpotError(
          `HubSpot refused to ${what}: the access token lacks ${scopes.length > 0 ? `the scope ${scopes.join(" or ")}` : "a scope"}`,
          403,
        );
      }
      throw new HubSpotError(`HubSpot answered HTTP ${response.status} to ${what}`, response.status);
    }
    try {
      return { body: (await response.json()) as unknown, status: response.status };
    } catch (error) {
      if (this.signal.aborted) throw error;
      throw new HubSpotError(`HubSpot sent an unexpected answer to ${what}`);
    }
  }

  /** Every page of a list. */
  private async *pages<T>(
    file: string,
    query: Record<string, string>,
    what: string,
    requireTotal = false,
  ): AsyncGenerator<T[]> {
    let after: string | null = null;
    const cursors = new Set<string>();
    let total: unknown;
    let count = 0;
    for (;;) {
      const params = new URLSearchParams(query);
      if (after) params.set("after", after);
      const body = await this.json<Paged>(`${file}?${params}`, what);
      const page = resultsOf<T>(body, what);
      if (
        (requireTotal || body.total != null) &&
        (!Number.isSafeInteger(body.total) || (total != null && body.total !== total))
      )
        throw new HubSpotError(`HubSpot could not ${what} completely`);
      total ??= body.total;
      count += page.length;
      const next = nextAfter(body);
      if ((body.paging?.next != null && !next) || (!next && total != null && total !== count))
        throw new HubSpotError(`HubSpot could not ${what} completely`);
      if (next && cursors.has(next)) throw new HubSpotError(`HubSpot sent the same page twice to ${what}`);
      yield page;
      if (!next) return;
      cursors.add(next);
      after = next;
    }
  }

  /** Lists search uses an offset in the POST body, unlike the other reads. */
  async *segments(): AsyncGenerator<Group> {
    let offset = 0;
    let count = 0;
    let total: number | undefined;
    for (;;) {
      const body = await this.json<{ lists: Segment[]; total: number; offset: number; hasMore: boolean }>(
        "/crm/v3/lists/search",
        "list segments",
        {
          method: "POST",
          body: JSON.stringify({ query: "", offset, count: PAGE_SIZE, additionalProperties: [] }),
        },
      );
      if (
        !Array.isArray(body?.lists) ||
        typeof body.hasMore !== "boolean" ||
        !Number.isSafeInteger(body.total)
      )
        throw new HubSpotError("HubSpot sent an unexpected answer to list segments");
      total ??= body.total;
      count += body.lists.length;
      if (
        body.total !== total ||
        (body.hasMore
          ? !Number.isSafeInteger(body.offset) ||
            body.offset <= offset ||
            !body.lists.length ||
            count >= total
          : count !== total)
      )
        throw new HubSpotError("HubSpot could not list segments completely");
      for (const summary of body.lists) {
        const id = checkId(summary?.listId);
        yield { id, details: () => this.definition(id, summary), rows: this.members(id) };
      }
      if (!body.hasMore) return;
      offset = body.offset;
    }
  }

  private async definition(id: string, summary: Segment) {
    const body = await this.json<{ list?: SegmentDefinition }>(
      `/crm/v3/lists/${id}?includeFilters=true`,
      "read a segment definition",
    );
    const list = body?.list;
    if (
      !list ||
      checkId(list.listId) !== id ||
      typeof list.name !== "string" ||
      typeof list.objectTypeId !== "string" ||
      typeof list.processingType !== "string"
    )
      throw new HubSpotError("HubSpot sent an incomplete segment definition");
    return { ...list, additionalProperties: summary.additionalProperties };
  }

  private async *members(id: string) {
    let previous = -1;
    for await (const page of this.pages<{ recordId?: unknown }>(
      `/crm/v3/lists/${id}/memberships`,
      { limit: "250" },
      "list segment members",
    )) {
      for (const row of page) {
        const key = checkId(row?.recordId);
        // The API orders memberships by ID. A repeat could overwrite an earlier chunk.
        if (Number(key) <= previous) throw new HubSpotError("HubSpot sent segment members out of order");
        previous = Number(key);
        yield { key, row };
      }
    }
  }

  async *marketingEvents(): AsyncGenerator<Group> {
    // This endpoint includes events created by other apps and by hand.
    for await (const page of this.pages<MarketingEvent>(
      "/marketing/marketing-events/v3",
      { limit: String(PAGE_SIZE) },
      "list marketing events",
    )) {
      for (const event of page) {
        const id = checkId(event?.objectId);
        if (typeof event.eventName !== "string")
          throw new HubSpotError("HubSpot sent an incomplete marketing event");
        yield { id, details: async () => event, rows: this.participants(id) };
      }
    }
  }

  private async *participants(id: string) {
    let index = 0;
    for await (const page of this.pages<Participation>(
      `/marketing/v3/marketing-events/participations/${id}/breakdown`,
      { limit: String(PAGE_SIZE) },
      "list marketing event participants",
      true,
    )) {
      for (const row of page) {
        checkId(row?.associations?.contact?.contactId);
        if (
          checkId(row.associations?.marketingEvent?.marketingEventId) !== id ||
          typeof row.properties?.attendanceState !== "string"
        )
          throw new HubSpotError("HubSpot sent an incomplete marketing event participation");
        // Participation IDs are opaque and a contact can occur more than once.
        index += 1;
        yield { key: String(index), row };
      }
    }
  }

  async account(): Promise<{ portalId: number | null }> {
    const body = await this.json<{ portalId?: unknown }>("/account-info/v3/details", "read the account");
    return { portalId: typeof body.portalId === "number" ? body.portalId : null };
  }

  /** Owners, also deactivated ones (older records still name them), by ID. */
  async owners(): Promise<{ id?: unknown }[]> {
    const owners: { id?: unknown }[] = [];
    for (const archived of ["false", "true"]) {
      for await (const page of this.pages<{ id?: unknown }>(
        "/crm/v3/owners",
        { limit: "500", archived },
        "list the owners",
      ))
        owners.push(...page);
    }
    return owners.sort(numeric);
  }

  async pipelines(object: string): Promise<{ id?: unknown }[]> {
    const what = `read the pipelines of ${object}`;
    const body = await this.json<unknown>(`/crm/v3/pipelines/${object}`, what);
    return resultsOf<{ id?: unknown }>(body, what).sort((a, b) => byText(a.id, b.id));
  }

  /**
   * An object's property definitions: also the sensitive and highly
   * sensitive ones, which HubSpot lists only when asked for them (reading
   * their definitions needs no extra scope; reading their values does).
   */
  async properties(object: string): Promise<Properties> {
    const what = `read the properties of ${object}`;
    const listed = async (query: string) =>
      resultsOf<{ name?: unknown }>(
        await this.json<unknown>(`/crm/v3/properties/${object}?archived=false${query}`, what),
        what,
      ).filter((property): property is { name: string } => typeof property.name === "string");
    const definitions = await listed("");
    const tiers = new Map<string, string[]>();
    for (const { tier } of SENSITIVE_TIERS) {
      const list = await listed(`&dataSensitivity=${tier}`);
      definitions.push(...list);
      tiers.set(
        tier,
        list.map((property) => property.name),
      );
    }
    return { definitions: definitions.sort((a, b) => byText(a.name, b.name)), tiers };
  }

  /** The IDs of an object's records, sorted, without duplicates. */
  async ids(object: string): Promise<Float64Array> {
    const ids = new IdList();
    for await (const page of this.pages<{ id?: unknown }>(
      `/crm/v3/objects/${object}`,
      { limit: String(PAGE_SIZE), archived: "false", properties: "hs_object_id" },
      `list ${object}`,
    )) {
      for (const record of page) ids.push(record.id);
    }
    return ids.sorted();
  }

  /**
   * Records with the given properties, by ID. Each ID asked for must come
   * back, or HubSpot must say it did not find it (deleted since the list);
   * anything else fails the read.
   */
  async records(
    object: string,
    properties: string[],
    ids: string[],
    what = `read ${object}`,
  ): Promise<RawRecord[]> {
    const answer = await this.batch(`/crm/v3/objects/${object}/batch/read?archived=false`, what, {
      properties,
      inputs: ids.map((id) => ({ id })),
    });
    const asked = new Set(ids);
    const records = resultsOf<RawRecord>(answer.body, what);
    const gone = notFoundIds(answer, asked, what);
    const found = new Set<string>();
    for (const record of records) {
      const id = checkId(record.id);
      if (!asked.has(id) || found.has(id))
        throw new HubSpotError(`HubSpot sent an unexpected answer to ${what}`);
      found.add(id);
    }
    if (ids.some((id) => !found.has(id) && !gone.has(id))) {
      throw new HubSpotError(`HubSpot did not send every record to ${what}`);
    }
    return records.sort(numeric);
  }

  /**
   * The associations of records with another object, every page, through
   * the batch read: a record with more pages is asked for again with its
   * cursor. Hands them on in the order of `ids` (sorted), each group as soon
   * as the records before it are complete; records without any are left
   * out. An answer with an error other than "not found", a 207 that leaves
   * out a record without saying it was not found, or a record not found
   * between its pages fails the read.
   */
  async associations(
    from: string,
    to: string,
    ids: string[],
    use: (found: Associations) => Promise<void>,
  ): Promise<void> {
    const what = `read the associations of ${from} with ${to}`;
    const targets = new Map<string, AssociationTarget[]>(ids.map((id) => [id, []]));
    let inputs: { id: string; after?: string }[] = ids.map((id) => ({ id }));
    let first = true;
    let written = 0;
    while (inputs.length > 0) {
      const asked = new Map(inputs.map((input) => [input.id, input.after]));
      const answer = await this.batch(`/crm/v4/associations/${from}/${to}/batch/read`, what, { inputs });
      const gone = notFoundIds(answer, new Set(asked.keys()), what);
      const answered = new Set<string>();
      const next: { id: string; after: string }[] = [];
      for (const result of resultsOf<{ from?: { id?: unknown }; to?: unknown } & Paged>(answer.body, what)) {
        const id = checkId(result.from?.id);
        if (!asked.has(id) || answered.has(id)) {
          throw new HubSpotError(`HubSpot sent an unexpected answer to ${what}`);
        }
        answered.add(id);
        if (Array.isArray(result.to)) targets.get(id)!.push(...(result.to as AssociationTarget[]));
        const after = nextAfter(result);
        if (after === null) continue;
        if (after === asked.get(id)) throw new HubSpotError(`HubSpot sent the same page twice to ${what}`);
        next.push({ id, after });
      }
      // A first 200 leaves out records without associations; a 207 must account for each (an answer,
      // or "not found"). A record asked for again with its cursor must answer: gone since, its
      // earlier pages are not all of it.
      const complete = first
        ? !answer.multiStatus || [...asked.keys()].every((id) => answered.has(id) || gone.has(id))
        : gone.size === 0 && [...asked.keys()].every((id) => answered.has(id));
      if (!complete) throw new HubSpotError(`HubSpot could not ${what} completely`);
      first = false;
      inputs = next;
      const open = new Set(next.map((input) => input.id));
      for (; written < ids.length && !open.has(ids[written]!); written += 1) {
        const id = ids[written]!;
        const list = targets.get(id)!;
        targets.delete(id);
        if (list.length > 0) await use({ from: id, to: list });
      }
    }
  }

  /** The association types between two objects, with their labels, sorted. */
  async labels(from: string, to: string): Promise<unknown[]> {
    const what = `read the association labels of ${from} with ${to}`;
    const body = await this.json<unknown>(`/crm/v4/associations/${from}/${to}/labels`, what);
    return resultsOf<{ category?: unknown; typeId?: unknown }>(body, what).sort(
      (a, b) => byText(a.category, b.category) || (Number(a.typeId) || 0) - (Number(b.typeId) || 0),
    );
  }
}

/** A record ID as HubSpot sends it: digits that a number holds exactly. */
function checkId(id: unknown): string {
  const text = typeof id === "number" ? String(id) : typeof id === "string" ? id : "";
  if (!/^\d{1,16}$/.test(text) || !Number.isSafeInteger(Number(text)) || String(Number(text)) !== text) {
    throw new HubSpotError("HubSpot sent an unexpected record ID");
  }
  return text;
}

/** Record IDs as numbers (8 bytes each, for accounts with millions of records). */
class IdList {
  private data = new Float64Array(1024);
  private count = 0;

  push(id: unknown) {
    const value = Number(checkId(id));
    if (this.count === this.data.length) {
      const bigger = new Float64Array(this.data.length * 2);
      bigger.set(this.data);
      this.data = bigger;
    }
    this.data[this.count] = value;
    this.count += 1;
  }

  sorted(): Float64Array {
    const ids = this.data.subarray(0, this.count).sort();
    let unique = 0;
    for (const id of ids) {
      if (unique > 0 && ids[unique - 1] === id) continue;
      ids[unique] = id;
      unique += 1;
    }
    return ids.slice(0, unique);
  }
}

function* batches(ids: Float64Array, size: number): Generator<string[]> {
  for (let start = 0; start < ids.length; start += size) {
    yield Array.from(ids.subarray(start, start + size), (id) => String(id));
  }
}

/** Runs `work` on each batch, a few at a time, and hands the results to `use` in their order. */
async function inOrder<T, R>(
  batchList: Iterable<T>,
  work: (batch: T) => Promise<R>,
  use: (result: R) => Promise<void>,
) {
  const iterator = batchList[Symbol.iterator]();
  const pending: Promise<R>[] = [];
  const refill = () => {
    while (pending.length < CONCURRENCY) {
      const next = iterator.next();
      if (next.done) return;
      const promise = work(next.value);
      // A failure shows when its turn comes; until then it must not count as unhandled.
      promise.catch(() => undefined);
      pending.push(promise);
    }
  };
  refill();
  while (pending.length > 0) {
    const result = await pending.shift()!;
    refill();
    await use(result);
  }
}

/** One line of a record: its ID, times, and the properties that have a value, sorted by name. */
export function recordLine(record: RawRecord): string {
  const properties: Record<string, unknown> = {};
  for (const name of Object.keys(record.properties ?? {}).sort()) {
    const value = record.properties![name];
    if (value !== null && value !== undefined) properties[name] = value;
  }
  return JSON.stringify({
    id: String(record.id),
    createdAt: record.createdAt ?? null,
    updatedAt: record.updatedAt ?? null,
    properties,
  });
}

/** One line of a record's associations: the associated records, by ID, with their types and labels. */
function associationLine(associations: Associations): string {
  const to = associations.to
    .map((target) => ({
      id: checkId(target.toObjectId),
      types: (target.associationTypes ?? [])
        .map((type) => ({
          category: type.category ?? null,
          typeId: type.typeId ?? null,
          label: type.label ?? null,
        }))
        .sort((a, b) => byText(a.category, b.category) || (Number(a.typeId) || 0) - (Number(b.typeId) || 0)),
    }))
    .sort(numeric);
  return JSON.stringify({ from: associations.from, to });
}

type ChunkLimits = { max: number; min: number; divisor: number };

/** A file holds at most `max` lines, and ends early (after `min`) at a line whose ID's hash is a multiple of `divisor`. */
export function chunkLimits(max: number): ChunkLimits {
  return { max, min: Math.max(1, Math.floor(max / 5)), divisor: Math.max(1, Math.round((max * 2) / 5)) };
}

const idHash = (id: string) => createHash("sha256").update(id).digest().readUInt32BE(0);

/** Writes lines, in the order of their IDs, into files of the spool; each file's hash is its version. */
class ChunkWriter {
  readonly items: OutlineItem[] = [];
  lines = 0;
  private handle: FileHandle | null = null;
  private file = "";
  private hash = createHash("sha256");
  private size = 0;
  private count = 0;
  private buffer: string[] = [];
  private buffered = 0;

  constructor(
    private readonly spool: string,
    private readonly folder: string,
    private readonly prefix: string,
    private readonly limits: ChunkLimits,
  ) {}

  async add(id: string, line: string) {
    if (!this.handle) {
      this.file = `${this.folder}/${this.prefix}-${id}.ndjson`;
      const target = path.join(this.spool, this.file);
      await mkdir(path.dirname(target), { recursive: true });
      this.handle = await open(target, "w");
    }
    const text = `${line}\n`;
    const bytes = Buffer.byteLength(text);
    this.hash.update(text);
    this.size += bytes;
    this.count += 1;
    this.lines += 1;
    this.buffer.push(text);
    this.buffered += bytes;
    if (this.buffered >= FLUSH_BYTES) await this.flush();
    const { max, min, divisor } = this.limits;
    if (this.count >= max || (this.count >= min && idHash(id) % divisor === 0)) await this.end();
  }

  /** Writes the buffered lines, every byte: a write may take fewer than it was given. */
  private async flush() {
    if (this.buffer.length === 0) return;
    const data = Buffer.from(this.buffer.join(""));
    for (let offset = 0; offset < data.length;) {
      const { bytesWritten } = await this.handle!.write(data, offset, data.length - offset);
      if (bytesWritten <= 0) throw new Error("A spool file could not be written");
      offset += bytesWritten;
    }
    this.buffer = [];
    this.buffered = 0;
  }

  private async end() {
    if (!this.handle) return;
    await this.flush();
    await this.handle.close();
    this.handle = null;
    this.items.push({ path: this.file, version: this.hash.digest("hex"), size: this.size, modTime: null });
    this.hash = createHash("sha256");
    this.size = 0;
    this.count = 0;
  }

  async finish(): Promise<OutlineItem[]> {
    await this.end();
    return this.items;
  }

  /** Closes an open file after a failure; what was written stays in the spool, unlisted. */
  async discard() {
    await this.handle?.close().catch(() => undefined);
    this.handle = null;
  }
}

/** A small file of the export, held in memory; its version is its content's hash. */
function exportFile(file: string, value: unknown): OutlineItem {
  const content = `${JSON.stringify(value, null, 2)}\n`;
  return {
    path: file,
    version: createHash("sha256").update(content).digest("hex"),
    size: Buffer.byteLength(content),
    modTime: null,
    content,
  };
}

/** Publish a definition together with all its rows. Keep even large filters out of memory between groups. */
async function spoolGroup(
  spool: string,
  kind: "segments" | "marketing-events",
  group: Group,
  limits: ChunkLimits,
) {
  const folder = `${kind}/${group.id}`;
  const segment = kind === "segments";
  const file = exportFile(`${folder}/${segment ? "definition" : "event"}.json`, await group.details());
  await mkdir(path.join(spool, folder), { recursive: true });
  await writeFile(path.join(spool, file.path), file.content!);
  delete file.content;
  const writer = new ChunkWriter(spool, folder, segment ? "members" : "participants", limits);
  try {
    for await (const { key, row } of group.rows) await writer.add(key, JSON.stringify(row));
    return { files: [file, ...(await writer.finish())], rows: writer.lines };
  } finally {
    await writer.discard();
  }
}

function clientOf(source: SourceRow, signal: AbortSignal, options: ClientOptions) {
  return new HubSpotClient(sourceSecret(source, "accessToken"), signal, options);
}

/** The Test button: the account's ID, and whether contacts can be read. */
export async function testHubSpot(source: SourceRow, options: ClientOptions = {}): Promise<SourceTest> {
  const signal = AbortSignal.timeout(90_000);
  try {
    const client = clientOf(source, signal, options);
    let portalId: number | null = null;
    try {
      portalId = (await client.account()).portalId;
    } catch (error) {
      // Not every token may read the account's details; the contacts tell enough.
      if (!isPartial(error)) throw error;
    }
    await client.json<unknown>(`/crm/v3/objects/contacts?limit=1&archived=false`, "list contacts");
    return {
      ok: true,
      message:
        portalId !== null
          ? `HubSpot answers for account ${portalId}. Contacts can be read.`
          : "HubSpot answers. Contacts can be read.",
      items: null,
      bytes: null,
      freeBytes: null,
    };
  } catch (error) {
    return {
      ok: false,
      message: signal.aborted
        ? "HubSpot did not answer in time"
        : error instanceof Error
          ? error.message
          : "HubSpot could not be reached",
      items: null,
      bytes: null,
      freeBytes: null,
    };
  }
}

/** Where `list` writes the records for `fetch`: beside the copy, never in it. */
export const spoolDir = (sourceId: string) => path.join(outlineStateDir(sourceId), "spool");

/**
 * The source for the backup. Reads the whole account while listing (the
 * records into the spool, the small lists into memory); `fetch` moves the
 * files the backup asks for into the copy. An object HubSpot refuses (a
 * missing scope) is a line in the run's log, and its files stay as they
 * are; a refused token or the daily limit fails the run.
 */
export function hubspotOutline(
  source: SourceRow,
  options: ClientOptions & {
    signal: AbortSignal;
    log: (line: string) => Promise<void>;
    /** Records per file, at most. */
    chunkRecords?: number;
  },
): OutlineSource {
  const client = clientOf(source, options.signal, options);
  const spool = spoolDir(source.id);
  const limits = chunkLimits(options.chunkRecords ?? CHUNK_RECORDS);

  return {
    async list() {
      await rm(spool, { recursive: true, force: true });
      await mkdir(spool, { recursive: true });
      const items: OutlineItem[] = [];
      const errors: string[] = [];
      const warnings: string[] = [];
      /** Files ("x.json") and folders ("x/") whose list failed: they stay as they are. */
      const kept: string[] = [];
      const failed = (entries: string[], error: unknown) => {
        if (!isPartial(error)) throw error;
        kept.push(...entries);
        errors.push((error as Error).message);
      };

      let portalId: number | null = null;
      try {
        portalId = (await client.account()).portalId;
      } catch (error) {
        if (!isPartial(error)) throw error;
      }

      let owners: number | null = null;
      try {
        const list = await client.owners();
        items.push(exportFile("owners.json", list));
        owners = list.length;
      } catch (error) {
        failed(["owners.json"], error);
      }
      for (const object of PIPELINE_TYPES) {
        try {
          items.push(exportFile(`pipelines/${object}.json`, await client.pipelines(object)));
        } catch (error) {
          failed([`pipelines/${object}.json`], error);
        }
      }

      /** Records of each object that could be read; the IDs of record types, for their associations. */
      const counts = new Map<ObjectType, number>();
      const idsOf = new Map<ObjectType, Float64Array>();
      let objectError: string | undefined;
      for (const object of OBJECT_TYPES) {
        options.signal.throwIfAborted();
        const writer = new ChunkWriter(spool, object, "records", limits);
        try {
          const properties = await client.properties(object);
          const ids = await client.ids(object);
          let names = properties.definitions.map((property) => property.name);
          for (const { tier, label } of SENSITIVE_TIERS) {
            const tierNames = new Set(properties.tiers.get(tier));
            if (tierNames.size === 0 || ids.length === 0) continue;
            try {
              // One record first: HubSpot refuses (403) a read of properties the key may not read.
              await client.records(
                object,
                [...tierNames],
                [String(ids[0])],
                `read the ${label} properties of ${object}`,
              );
            } catch (error) {
              if (!(error instanceof HubSpotError) || error.upstream !== 403) throw error;
              names = names.filter((name) => !tierNames.has(name));
              warnings.push(`${error.message}; the export leaves out their values`);
            }
          }
          await inOrder(
            batches(ids, PAGE_SIZE),
            (batch) => client.records(object, names, batch),
            async (records) => {
              for (const record of records) await writer.add(String(record.id), recordLine(record));
            },
          );
          items.push(
            exportFile(`properties/${object}.json`, properties.definitions),
            ...(await writer.finish()),
          );
          counts.set(object, writer.lines);
          if ((RECORD_TYPES as readonly string[]).includes(object)) idsOf.set(object, ids);
          await options.log(`${object}: ${writer.lines} records`);
        } catch (error) {
          failed([`${object}/`, `properties/${object}.json`], error);
          objectError ??= errors.at(-1);
        } finally {
          await writer.discard();
        }
      }
      if (counts.size === 0) {
        throw new HubSpotError(`No object could be read from HubSpot. ${objectError ?? ""}`.trim());
      }

      const links: Record<string, number | null> = {};
      for (const [from, to] of ASSOCIATION_PAIRS) {
        options.signal.throwIfAborted();
        const folder = `associations/${from}-${to}`;
        const ids = idsOf.get(from);
        links[`${from}-${to}`] = null;
        if (!ids || !counts.has(to)) {
          // One of the two could not be read (its error is in the log already).
          kept.push(`${folder}/`);
          continue;
        }
        try {
          // The types and labels of both directions: inverse type IDs and labels live there.
          const labels: Record<string, unknown[]> = { [`${from}-${to}`]: await client.labels(from, to) };
          if (to !== from) labels[`${to}-${from}`] = await client.labels(to, from);
          items.push(exportFile(`${folder}/labels.json`, labels));
        } catch (error) {
          failed([`${folder}/labels.json`], error);
        }
        if (ids.length === 0 || counts.get(to) === 0) {
          links[`${from}-${to}`] = 0;
          continue;
        }
        const writer = new ChunkWriter(spool, folder, "from", limits);
        try {
          for (const batch of batches(ids, ASSOCIATION_BATCH)) {
            options.signal.throwIfAborted();
            await client.associations(from, to, batch, (found) =>
              writer.add(found.from, associationLine(found)),
            );
          }
          items.push(...(await writer.finish()));
          links[`${from}-${to}`] = writer.lines;
        } catch (error) {
          failed([`${folder}/`], error);
        } finally {
          await writer.discard();
        }
      }
      await options.log(
        `Associations: ${Object.values(links).reduce<number>((sum, count) => sum + (count ?? 0), 0)} records with associations`,
      );

      // A failure in a single group keeps its folder. A failed outer listing
      // keeps the entire category, including groups we haven't reached yet.
      const groups = async (kind: "segments" | "marketing-events") => {
        const segments = kind === "segments";
        const pending: OutlineItem[] = [];
        const seen = new Set<string>();
        let rows = 0;
        let complete = true;
        try {
          for await (const group of segments ? client.segments() : client.marketingEvents()) {
            if (seen.has(group.id)) throw new HubSpotError(`HubSpot sent a duplicate ID for ${kind}`);
            seen.add(group.id);
            try {
              const result = await spoolGroup(spool, kind, group, limits);
              for (const file of result.files) pending.push(file);
              rows += result.rows;
            } catch (error) {
              failed([`${kind}/${group.id}/`], error);
              complete = false;
            }
          }
        } catch (error) {
          failed([`${kind}/`], error);
          return { count: null, rows: null };
        }
        for (const item of pending) items.push(item);
        await options.log(
          `${kind}: ${seen.size} listed, ${rows} ${segments ? "memberships" : "participations"} saved`,
        );
        return { count: complete ? seen.size : null, rows: complete ? rows : null };
      };
      const segments = await groups("segments");
      const events = await groups("marketing-events");

      items.push(
        exportFile("export.json", {
          format: 1,
          exportedAt: new Date().toISOString(),
          portalId,
          objects: Object.fromEntries(OBJECT_TYPES.map((object) => [object, counts.get(object) ?? null])),
          associations: links,
          owners,
          segments: segments.count,
          memberships: segments.rows,
          marketingEvents: events.count,
          participations: events.rows,
          problems: errors.length,
        }),
      );
      return {
        items,
        errors,
        warnings: [
          ...warnings,
          ...(errors.length > 0
            ? [
                `${errors.length} list(s) could not be read from HubSpot; the snapshot keeps their earlier version`,
              ]
            : []),
        ],
        keep: (file) => kept.some((entry) => (entry.endsWith("/") ? file.startsWith(entry) : file === entry)),
      };
    },

    async fetch(batch, root) {
      const failures: FetchFailure[] = [];
      for (const item of batch) {
        options.signal.throwIfAborted();
        const from = path.join(spool, item.path);
        const target = path.join(root, item.path);
        await mkdir(path.dirname(target), { recursive: true });
        try {
          await rename(from, target);
          continue;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT") {
            failures.push({ path: item.path, message: "not in this run's export" });
            continue;
          }
          if (code !== "EXDEV") throw error;
        }
        // The spool is on another file system: a copy under a temporary name first.
        const temporary = `${target}.${randomBytes(4).toString("hex")}.part`;
        try {
          await copyFile(from, temporary);
          await rename(temporary, target);
          await rm(from, { force: true });
        } catch (error) {
          await rm(temporary, { force: true });
          if (options.signal.aborted) throw error;
          failures.push({ path: item.path, message: "could not be moved into the local copy" });
        }
      }
      return failures;
    },

    async close() {
      await rm(spool, { recursive: true, force: true });
    },
  };
}
