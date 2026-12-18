import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encryptSecret } from "../core/crypto";
import { spoolDir } from "./export-spool";
import { ASSOCIATION_PAIRS, HubSpotClient, hubspotOutline, missingScopes, testHubSpot } from "./hubspot";
import type { OutlineItem } from "./outline";
import type { SourceRow } from "./service";

// The spool's writes go through `open`: a test makes them take fewer bytes at once.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return { ...actual, open: vi.fn(actual.open) };
});

type Account = {
  segments?: { listId: string; members: string[] }[];
  events?: { objectId: string; contacts: string[] }[];
  /** Record IDs by object, in the order the list answers them. */
  records: Record<string, number[]>;
  /** Associated IDs, by "<from>-<to>" and the from ID. */
  associations?: Record<string, Record<number, number[]>>;
  /** Errors of the association batch reads, by "<from>-<to>" (the answer is then a 207). */
  associationErrors?: Record<string, unknown[]>;
  /** Pairs whose association batch reads HubSpot answers with 400. */
  badRequest?: string[];
  /** Association types and labels, by "<from>-<to>". */
  labels?: Record<string, { category: string; typeId: number; label: string | null }[]>;
  /** Properties listed only with their tier; a refused tier answers 403 to reads of its values. */
  sensitive?: { object: string; tier: string; names: string[]; refused?: boolean }[];
  /** Records a batch read leaves out, by object, with the error it sends (none: a short answer). */
  dropped?: Record<string, { ids: number[]; error?: unknown }>;
  /** Objects whose every request HubSpot refuses (a missing scope). */
  refused?: string[];
  /** Answers 429 to the first request of a path, once. */
  tooMany?: { path: string; policy: string };
  /** IDs listed but gone by the time they are read. */
  deleted?: number[];
  token?: string;
};

const PROPERTIES = ["email", "firstname", "hs_object_id", "lastname"];

/** A stand-in for HubSpot's API: lists in pages of 2, batch reads, v4 associations in pages of 2. */
function fakeHubSpot(account: Account) {
  const calls: string[] = [];
  const batchReads: { object: string; properties: string[]; ids: string[] }[] = [];
  const associationReads: { pair: string; inputs: { id: string; after?: string }[] }[] = [];
  let tooMany = account.tooMany ? 1 : 0;
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
  const page = <T>(list: T[], after: string | null, size = 2) => {
    const start = Number(after ?? 0);
    const next = start + size < list.length ? { next: { after: String(start + size) } } : undefined;
    return { results: list.slice(start, start + size), ...(next ? { paging: next } : {}) };
  };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(`${init?.method ?? "GET"} ${url.pathname}`);
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${account.token ?? "pat-eu1-token"}`) {
      return json({ status: "error", category: "INVALID_AUTHENTICATION" }, 401);
    }
    if (tooMany > 0 && url.pathname === account.tooMany!.path) {
      tooMany -= 1;
      return json({ status: "error", policyName: account.tooMany!.policy }, 429, { "retry-after": "2" });
    }
    const object = /^\/crm\/v[34]\/(?:objects|properties|pipelines|associations)\/([a-z]+)/.exec(
      url.pathname,
    )?.[1];
    const to = /^\/crm\/v4\/(?:associations\/[a-z]+|objects\/[a-z]+\/\d+\/associations)\/([a-z]+)/.exec(
      url.pathname,
    )?.[1];
    if ((object && account.refused?.includes(object)) || (to && account.refused?.includes(to))) {
      return json(
        {
          status: "error",
          message: "This app hasn't been granted all required scopes to make this call.",
          errors: [
            {
              message: "One or more of the following scopes are required.",
              context: {
                requiredGranularScopes: [object === "tickets" ? "tickets" : `crm.objects.${object}.read`],
              },
            },
          ],
          category: "MISSING_SCOPES",
        },
        403,
      );
    }
    if (url.pathname === "/account-info/v3/details")
      return json({ portalId: 4711, timeZone: "Europe/Berlin" });
    const after = url.searchParams.get("after");
    if (url.pathname === "/crm/v3/lists/search" && init?.method === "POST") {
      const { offset, query } = JSON.parse(String(init.body)) as { offset: number; query: string };
      if (query !== "") return json({}, 400);
      const segments = account.segments ?? [];
      const lists = segments.slice(offset, offset + 2).map(({ listId }) => ({
        listId,
        additionalProperties: { hs_folder_name: "Workshops" },
      }));
      const next = offset + lists.length;
      return json({ lists, total: segments.length, offset: next, hasMore: next < segments.length });
    }
    const segment = /^\/crm\/v3\/lists\/(\d+)(\/memberships)?$/.exec(url.pathname);
    if (segment) {
      const entry = account.segments?.find((item) => item.listId === segment[1]);
      if (!entry) return json({}, 404);
      if (segment[2]) {
        return json(
          page(
            entry.members.map((recordId) => ({ recordId, membershipTimestamp: "2026-01-01T00:00:00Z" })),
            after,
          ),
        );
      }
      const dynamic = entry.listId === "1";
      const filters = dynamic && url.searchParams.get("includeFilters") === "true";
      return json({
        list: {
          listId: entry.listId,
          name: "Workshop",
          objectTypeId: "0-1",
          processingType: dynamic ? "DYNAMIC" : "MANUAL",
          ...(filters ? { filterBranch: { filterBranchType: "OR", filters: [] } } : {}),
        },
      });
    }
    if (url.pathname === "/marketing/marketing-events/v3") {
      return json(
        page(
          (account.events ?? []).map(({ objectId }) => ({
            objectId,
            eventName: "Workshop",
            customProperties: [{ name: "format", value: "online" }],
          })),
          after,
        ),
      );
    }
    const event = /^\/marketing\/v3\/marketing-events\/participations\/(\d+)\/breakdown$/.exec(url.pathname);
    if (event) {
      const entry = account.events?.find((item) => item.objectId === event[1]);
      if (!entry) return json({}, 404);
      const rows = entry.contacts.map((contactId) => ({
        id: "participation/" + contactId,
        associations: { contact: { contactId }, marketingEvent: { marketingEventId: entry.objectId } },
        properties: { attendanceState: "ATTENDED", attendanceDurationSeconds: 2400 },
      }));
      return json({ total: rows.length, ...page(rows, after) });
    }
    if (url.pathname === "/crm/v3/owners") {
      const owners =
        url.searchParams.get("archived") === "true"
          ? [{ id: "9", email: "gone@example.org", archived: true }]
          : [
              { id: "12", email: "grace@example.org", archived: false },
              { id: "3", email: "ada@example.org", archived: false },
            ];
      return json(page(owners, url.searchParams.get("after"), 1));
    }
    const pipeline = /^\/crm\/v3\/pipelines\/(deals|tickets)$/.exec(url.pathname);
    if (pipeline) return json({ results: [{ id: "default", label: "Pipeline", stages: [] }] });
    const properties = /^\/crm\/v3\/properties\/([a-z]+)$/.exec(url.pathname);
    if (properties) {
      const tier = url.searchParams.get("dataSensitivity");
      const names = tier
        ? (account.sensitive ?? [])
            .filter((entry) => entry.object === properties[1] && entry.tier === tier)
            .flatMap((entry) => entry.names)
        : [...PROPERTIES].reverse();
      return json({
        results: names.map((name) => ({
          name,
          label: name,
          type: "string",
          dataSensitivity: tier ?? "non_sensitive",
        })),
      });
    }
    const list = /^\/crm\/v3\/objects\/([a-z]+)$/.exec(url.pathname);
    if (list) {
      expect(url.searchParams.get("archived")).toBe("false");
      const ids = (account.records[list[1]!] ?? []).map((id) => ({ id: String(id), properties: {} }));
      return json(page(ids, url.searchParams.get("after")));
    }
    const read = /^\/crm\/v3\/objects\/([a-z]+)\/batch\/read$/.exec(url.pathname);
    if (read) {
      const body = JSON.parse(String(init?.body)) as { properties: string[]; inputs: { id: string }[] };
      batchReads.push({
        object: read[1]!,
        properties: body.properties,
        ids: body.inputs.map((item) => item.id),
      });
      const sensitive = (account.sensitive ?? []).filter((entry) => entry.object === read[1]);
      const refused = sensitive.find(
        (entry) => entry.refused && entry.names.some((name) => body.properties.includes(name)),
      );
      if (refused) {
        return json(
          {
            status: "error",
            category: "MISSING_SCOPES",
            errors: [
              { context: { requiredGranularScopes: [`crm.objects.${read[1]}.${refused.tier}.read`] } },
            ],
          },
          403,
        );
      }
      const dropped = account.dropped?.[read[1]!];
      if (dropped && body.inputs.some((item) => dropped.ids.includes(Number(item.id)))) {
        return json(
          {
            status: "COMPLETE",
            results: body.inputs
              .filter((item) => !dropped.ids.includes(Number(item.id)))
              .map((item) => ({ id: item.id, properties: { hs_object_id: item.id } })),
            ...(dropped.error ? { numErrors: 1, errors: [dropped.error] } : {}),
          },
          dropped.error ? 207 : 200,
        );
      }
      const found = body.inputs.filter((item) => !account.deleted?.includes(Number(item.id)));
      const missing = body.inputs.filter((item) => account.deleted?.includes(Number(item.id)));
      return json(
        {
          status: "COMPLETE",
          // In no particular order, as HubSpot does not promise one.
          results: found.reverse().map((item) => ({
            id: item.id,
            properties: {
              hs_object_id: item.id,
              firstname: `First ${item.id}`,
              lastname: null,
              email: `person${item.id}@example.org`,
              ...Object.fromEntries(
                sensitive
                  .flatMap((entry) => entry.names)
                  .filter((name) => body.properties.includes(name))
                  .map((name) => [name, `${name}-${item.id}`]),
              ),
            },
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-02-01T00:00:00Z",
            archived: false,
          })),
          ...(missing.length > 0
            ? {
                numErrors: 1,
                errors: [
                  {
                    status: "error",
                    category: "OBJECT_NOT_FOUND",
                    message: "Could not get some CONTACT objects, they may be deleted or not exist.",
                    context: { ids: missing.map((item) => item.id) },
                  },
                ],
              }
            : {}),
        },
        missing.length > 0 ? 207 : 200,
      );
    }
    const labels = /^\/crm\/v4\/associations\/([a-z]+)\/([a-z]+)\/labels$/.exec(url.pathname);
    if (labels) return json({ results: account.labels?.[`${labels[1]}-${labels[2]}`] ?? [] });
    const associations = /^\/crm\/v4\/associations\/([a-z]+)\/([a-z]+)\/batch\/read$/.exec(url.pathname);
    if (associations) {
      const key = `${associations[1]}-${associations[2]}`;
      const pair = account.associations?.[key] ?? {};
      const body = JSON.parse(String(init?.body)) as { inputs: { id: string; after?: string }[] };
      associationReads.push({ pair: key, inputs: body.inputs });
      if (account.badRequest?.includes(key)) {
        return json({ status: "error", category: "VALIDATION_ERROR", message: "Invalid input" }, 400);
      }
      const errors = account.associationErrors?.[key];
      return json(
        {
          status: "COMPLETE",
          results: body.inputs
            .filter((item) => pair[Number(item.id)])
            .map((item) => {
              const { results, ...paging } = page(
                pair[Number(item.id)]!.map((id) => ({
                  toObjectId: id,
                  associationTypes: [{ category: "HUBSPOT_DEFINED", typeId: 1, label: null }],
                })),
                item.after ?? null,
              );
              return { from: { id: item.id }, to: results, ...paging };
            }),
          ...(errors ? { numErrors: errors.length, errors } : {}),
        },
        errors ? 207 : 200,
      );
    }
    return json({ status: "error", message: "Not found" }, 404);
  }) as typeof fetch;
  return { fetchImpl, calls, batchReads, associationReads };
}

let source: SourceRow;
let root: string;
const waits: number[] = [];

const outlineOf = (fetchImpl: typeof fetch, chunkRecords?: number) =>
  hubspotOutline(source, {
    signal: new AbortController().signal,
    log: async () => undefined,
    fetchImpl,
    baseUrl: "https://api.hubapi.test",
    minIntervalMs: 0,
    delay: async (ms) => {
      waits.push(ms);
    },
    chunkRecords,
  });

const lines = async (file: string) =>
  (await readFile(file, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { id: string; properties: Record<string, unknown> });

const files = (items: OutlineItem[]) =>
  Object.fromEntries(
    items.filter((item) => item.content === undefined).map((item) => [item.path, item.version]),
  );

/** Virtual time: a wait ends once everything that can run ran, the earliest wait first. */
function virtualClock() {
  let time = 0;
  let order = 0;
  const timers: { at: number; order: number; resolve: () => void }[] = [];
  const settle = async () => {
    for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  return {
    now: () => time,
    delay: (ms: number) =>
      new Promise<void>((resolve) => {
        order += 1;
        timers.push({ at: time + ms, order, resolve });
      }),
    async run<T>(work: Promise<T>): Promise<T> {
      let done = false;
      work.then(
        () => (done = true),
        () => (done = true),
      );
      for (;;) {
        await settle();
        if (done) return work;
        timers.sort((a, b) => a.at - b.at || a.order - b.order);
        const next = timers.shift();
        if (!next) throw new Error("Nothing is waiting, and the work did not end");
        time = Math.max(time, next.at);
        next.resolve();
      }
    },
  };
}

describe("the HubSpot export", () => {
  beforeEach(async () => {
    source = {
      id: randomUUID(),
      config: {},
      secrets: { accessToken: encryptSecret("pat-eu1-token") },
    } as unknown as SourceRow;
    root = await mkdtemp(path.join(os.tmpdir(), "backup-hubspot-"));
    waits.length = 0;
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(spoolDir(source.id), { recursive: true, force: true });
  });

  it("lists every record with all properties, sorted by ID, and the small lists in memory", async () => {
    const fake = fakeHubSpot({
      records: { contacts: [5, 1, 3, 2, 4], companies: [7], deals: [] },
      associations: { "contacts-companies": { 1: [7], 3: [7] } },
    });
    const listing = await outlineOf(fake.fetchImpl).list(new Map());
    expect(listing.errors).toEqual([]);
    expect(listing.warnings).toEqual([]);
    const paths = listing.items.map((item) => item.path).sort();
    expect(paths).toEqual(
      expect.arrayContaining([
        "export.json",
        "owners.json",
        "pipelines/deals.json",
        "pipelines/tickets.json",
        "properties/contacts.json",
        "properties/calls.json",
        "contacts/records-1.ndjson",
        "companies/records-7.ndjson",
        "associations/contacts-companies/from-1.ndjson",
      ]),
    );
    // Objects without records have no files.
    expect(paths.some((file) => file.startsWith("deals/") || file.startsWith("calls/"))).toBe(false);

    // Listed in pages of 2, read in one batch with every property.
    const contactsReads = fake.batchReads.filter((read) => read.object === "contacts");
    expect(contactsReads).toEqual([
      { object: "contacts", properties: PROPERTIES, ids: ["1", "2", "3", "4", "5"] },
    ]);
    expect(fake.calls.filter((call) => call === "GET /crm/v3/objects/contacts")).toHaveLength(3);
    // Nothing is read for pairs with an empty side.
    expect(fake.calls.some((call) => call.startsWith("POST /crm/v4/associations/contacts/deals"))).toBe(
      false,
    );

    const spool = spoolDir(source.id);
    const records = await lines(path.join(spool, "contacts/records-1.ndjson"));
    expect(records.map((record) => record.id)).toEqual(["1", "2", "3", "4", "5"]);
    // Properties sorted by name; empty ones are left out.
    expect(records[0]).toEqual({
      id: "1",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-02-01T00:00:00Z",
      properties: { email: "person1@example.org", firstname: "First 1", hs_object_id: "1" },
    });
    const item = listing.items.find((entry) => entry.path === "contacts/records-1.ndjson")!;
    expect(item.content).toBeUndefined();
    expect(item.size).toBe((await stat(path.join(spool, item.path))).size);
    expect(item.version).toMatch(/^[0-9a-f]{64}$/);

    expect(await readFile(path.join(spool, "associations/contacts-companies/from-1.ndjson"), "utf8")).toBe(
      [1, 3]
        .map((id) =>
          JSON.stringify({
            from: String(id),
            to: [{ id: "7", types: [{ category: "HUBSPOT_DEFINED", typeId: 1, label: null }] }],
          }),
        )
        .join("\n") + "\n",
    );
    const owners = JSON.parse(
      String(listing.items.find((entry) => entry.path === "owners.json")!.content),
    ) as {
      id: string;
    }[];
    expect(owners.map((owner) => owner.id)).toEqual(["3", "9", "12"]);
    const summary = JSON.parse(
      String(listing.items.find((entry) => entry.path === "export.json")!.content),
    ) as {
      portalId: number;
      objects: Record<string, number | null>;
      associations: Record<string, number | null>;
    };
    expect(summary.portalId).toBe(4711);
    expect(summary.objects).toMatchObject({ contacts: 5, companies: 1, deals: 0, tickets: 0, emails: 0 });
    expect(summary.associations["contacts-companies"]).toBe(2);
    expect(Object.keys(summary.associations)).toHaveLength(ASSOCIATION_PAIRS.length);
  });

  it.each([
    [{}, false, false],
    [{ segments: true }, true, false],
    [{ marketingEvents: true }, false, true],
  ] as const)("only requests the selected HubSpot data for %j", async (config, segments, events) => {
    source.config = config;
    const fake = fakeHubSpot({ records: { contacts: [1] } });
    const listing = await outlineOf(fake.fetchImpl).list(new Map());
    expect(listing.warnings).toEqual([]);
    expect(fake.calls.includes("POST /crm/v3/lists/search")).toBe(segments);
    expect(fake.calls.includes("GET /marketing/marketing-events/v3")).toBe(events);
    expect(listing.items.some((item) => item.path === "contacts/records-1.ndjson")).toBe(true);
    const summary = JSON.parse(String(listing.items.find((item) => item.path === "export.json")!.content));
    expect(summary.segments).toBe(segments ? 0 : undefined);
    expect(summary.marketingEvents).toBe(events ? 0 : undefined);
  });

  it("continues an older source's existing coverage unless explicitly turned off", async () => {
    const previous = new Map([["segments/3/definition.json", "old"]]);
    const fake = fakeHubSpot({ records: { contacts: [1] }, segments: [{ listId: "3", members: ["1"] }] });
    const updated = await outlineOf(fake.fetchImpl).list(previous);
    expect(updated.items.map((item) => item.path)).toContain("segments/3/members-1.ndjson");
    expect(fake.calls).not.toContain("GET /marketing/marketing-events/v3");
    source.config = { segments: false };
    fake.calls.length = 0;
    const disabled = await outlineOf(fake.fetchImpl).list(previous);
    expect(fake.calls).not.toContain("POST /crm/v3/lists/search");
    expect(disabled.keep!("segments/3/definition.json")).toBe(false);
  });

  it("exports every page of segments, filters, members, marketing events and participants", async () => {
    source.config = { segments: true, marketingEvents: true };
    const fake = fakeHubSpot({
      records: { contacts: [1, 2, 3] },
      segments: [
        { listId: "1", members: ["1", "2", "3"] },
        { listId: "2", members: [] },
        { listId: "3", members: ["2"] },
      ],
      events: [
        { objectId: "11", contacts: ["1", "2", "3"] },
        { objectId: "12", contacts: [] },
        { objectId: "13", contacts: ["2"] },
      ],
    });
    const outline = outlineOf(fake.fetchImpl, 1);
    const listing = await outline.list(new Map());
    expect(listing.errors).toEqual([]);
    const summary = JSON.parse(
      String(listing.items.find((item) => item.path === "export.json")!.content),
    ) as unknown;
    expect(summary).toMatchObject({ segments: 3, memberships: 4, marketingEvents: 3, participations: 4 });
    const spooled = listing.items.filter((item) => item.content === undefined);
    expect(await outline.fetch(spooled, root)).toEqual([]);
    const read = async (file: string) => JSON.parse(await readFile(path.join(root, file), "utf8")) as unknown;
    expect(await read("segments/1/definition.json")).toMatchObject({
      listId: "1",
      objectTypeId: "0-1",
      filterBranch: { filterBranchType: "OR" },
      additionalProperties: { hs_folder_name: "Workshops" },
    });
    expect(await read("segments/1/members-3.ndjson")).toMatchObject({
      recordId: "3",
      membershipTimestamp: "2026-01-01T00:00:00Z",
    });
    expect(await read("segments/3/members-2.ndjson")).toMatchObject({ recordId: "2" });
    expect(await readdir(path.join(root, "segments/2"))).toEqual(["definition.json"]);
    expect(await read("marketing-events/11/event.json")).toMatchObject({
      objectId: "11",
      customProperties: [{ name: "format", value: "online" }],
    });
    expect(await read("marketing-events/11/participants-3.ndjson")).toMatchObject({
      associations: { contact: { contactId: "3" } },
      properties: { attendanceState: "ATTENDED", attendanceDurationSeconds: 2400 },
    });
    expect(await read("marketing-events/13/participants-1.ndjson")).toMatchObject({
      associations: { contact: { contactId: "2" } },
    });
    expect(await readdir(path.join(root, "marketing-events/12"))).toEqual(["event.json"]);
    expect(files((await outline.list(new Map())).items)).toEqual(files(listing.items));
  });

  it("keeps a segment or event together when a later page of its rows is incomplete", async () => {
    source.config = { segments: true, marketingEvents: true };
    const fake = fakeHubSpot({
      records: { contacts: [1] },
      segments: [
        { listId: "1", members: ["1", "2", "3"] },
        { listId: "2", members: [] },
      ],
      events: [
        { objectId: "7", contacts: ["1", "2", "3"] },
        { objectId: "8", contacts: [] },
      ],
    });
    const fetchImpl = (async (input, init) => {
      const url = new URL(String(input));
      if (url.searchParams.has("after")) {
        if (url.pathname.endsWith("/memberships"))
          return Response.json({ results: [], paging: { next: {} } });
        if (url.pathname.endsWith("/breakdown")) return Response.json({ results: [], total: 3 });
      }
      return fake.fetchImpl(input, init);
    }) as typeof fetch;
    const listing = await outlineOf(fetchImpl, 1).list(new Map());
    expect(listing.errors).toHaveLength(2);
    expect(listing.keep!("segments/1/members-2.ndjson")).toBe(true);
    expect(listing.keep!("marketing-events/7/event.json")).toBe(true);
    const paths = listing.items.map((item) => item.path);
    expect(paths.some((file) => /^(segments\/1|marketing-events\/7)\//.test(file))).toBe(false);
    expect(paths).toContain("segments/2/definition.json");
    expect(paths).toContain("marketing-events/8/event.json");
  });

  it("keeps the previous folders on an unfinished segment search or missing event scope", async () => {
    source.config = { segments: true, marketingEvents: true };
    const fake = fakeHubSpot({
      records: { contacts: [1] },
      segments: ["1", "2", "3"].map((listId) => ({ listId, members: [] })),
    });
    const fetchImpl = (async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/crm/v3/lists/search" && JSON.parse(String(init?.body)).offset === 2)
        return Response.json({ lists: [{ listId: "3" }], offset: 2, total: 3, hasMore: true });
      if (url.pathname === "/marketing/marketing-events/v3")
        return Response.json(
          { errors: [{ context: { requiredGranularScopes: ["crm.objects.marketing_events.read"] } }] },
          { status: 403 },
        );
      return fake.fetchImpl(input, init);
    }) as typeof fetch;
    const listing = await outlineOf(fetchImpl).list(new Map());
    expect(listing.errors).toEqual([
      "HubSpot could not list segments completely",
      "HubSpot refused to list marketing events: the access token lacks the scope crm.objects.marketing_events.read",
    ]);
    expect(listing.keep!("segments/1/definition.json")).toBe(true);
    expect(listing.keep!("segments/3/members-1.ndjson")).toBe(true);
    expect(listing.keep!("marketing-events/7/participants-1.ndjson")).toBe(true);
    expect(listing.items.some((item) => item.path.startsWith("segments/"))).toBe(false);
    expect(listing.items.map((item) => item.path)).toContain("contacts/records-1.ndjson");
  });

  it("splits records into files at stable boundaries: an unchanged account keeps its versions", async () => {
    const ids = Array.from({ length: 60 }, (_, index) => 1000 + index * 7);
    const first = await outlineOf(fakeHubSpot({ records: { contacts: ids } }).fetchImpl, 5).list(new Map());
    const before = files(first.items);
    const chunks = Object.keys(before).filter((file) => file.startsWith("contacts/"));
    expect(chunks.length).toBeGreaterThan(6);
    let total = 0;
    for (const chunk of chunks) {
      const records = await lines(path.join(spoolDir(source.id), chunk));
      expect(records.length).toBeLessThanOrEqual(5);
      expect(chunk).toBe(`contacts/records-${records[0]!.id}.ndjson`);
      total += records.length;
    }
    expect(total).toBe(60);

    // The same account again (listed in another order): the same files and versions.
    const again = await outlineOf(
      fakeHubSpot({ records: { contacts: [...ids].reverse() } }).fetchImpl,
      5,
    ).list(new Map());
    expect(files(again.items)).toEqual(before);

    // One record gone in the middle: only the files around it change.
    const fewer = await outlineOf(
      fakeHubSpot({ records: { contacts: ids.filter((id) => id !== ids[30]) } }).fetchImpl,
      5,
    ).list(new Map());
    const after = files(fewer.items);
    const changed = new Set(
      [...Object.keys(before), ...Object.keys(after)].filter((file) => before[file] !== after[file]),
    );
    expect(changed.size).toBeGreaterThan(0);
    expect(changed.size).toBeLessThanOrEqual(3);
  });

  it("waits as HubSpot asks after a 429, and leaves out records deleted since the list", async () => {
    const fake = fakeHubSpot({
      records: { contacts: [1, 2, 3] },
      deleted: [2],
      tooMany: { path: "/crm/v3/objects/contacts/batch/read", policy: "TEN_SECONDLY_ROLLING" },
    });
    const listing = await outlineOf(fake.fetchImpl).list(new Map());
    expect(listing.errors).toEqual([]);
    expect(waits.some((ms) => ms > 1500 && ms <= 2000)).toBe(true);
    expect(fake.calls.filter((call) => call === "POST /crm/v3/objects/contacts/batch/read")).toHaveLength(2);
    const records = await lines(path.join(spoolDir(source.id), "contacts/records-1.ndjson"));
    expect(records.map((record) => record.id)).toEqual(["1", "3"]);
  });

  it("fails the run when the daily limit is used up or the token is refused", async () => {
    const daily = fakeHubSpot({
      records: { contacts: [1] },
      tooMany: { path: "/crm/v3/objects/contacts", policy: "DAILY" },
    });
    await expect(outlineOf(daily.fetchImpl).list(new Map())).rejects.toThrow(/daily API limit/);
    const refused = fakeHubSpot({ records: { contacts: [1] }, token: "pat-eu1-other" });
    await expect(outlineOf(refused.fetchImpl).list(new Map())).rejects.toThrow(
      "HubSpot refused the access token",
    );
  });

  it("goes on without an object the token may not read, and keeps its files", async () => {
    const fake = fakeHubSpot({
      records: { contacts: [1], tickets: [5] },
      associations: { "contacts-tickets": { 1: [5] } },
      refused: ["tickets"],
    });
    const listing = await outlineOf(fake.fetchImpl).list(new Map());
    expect(listing.errors).toEqual([
      "HubSpot refused to read the pipelines of tickets: the access token lacks the scope tickets",
      "HubSpot refused to read the properties of tickets: the access token lacks the scope tickets",
    ]);
    expect(listing.warnings).toEqual([
      "2 list(s) could not be read from HubSpot; the snapshot keeps their earlier version",
    ]);
    expect(listing.items.some((item) => item.path.startsWith("tickets/"))).toBe(false);
    expect(listing.keep!("tickets/records-5.ndjson")).toBe(true);
    expect(listing.keep!("properties/tickets.json")).toBe(true);
    expect(listing.keep!("pipelines/tickets.json")).toBe(true);
    expect(listing.keep!("associations/contacts-tickets/from-1.ndjson")).toBe(true);
    expect(listing.keep!("associations/contacts-tickets/labels.json")).toBe(true);
    expect(listing.keep!("contacts/records-1.ndjson")).toBe(false);
    expect(listing.keep!("pipelines/deals.json")).toBe(false);
    // No request for associations with tickets.
    expect(fake.calls.some((call) => call.includes("/tickets/batch/read"))).toBe(false);

    const nothing = fakeHubSpot({ records: {}, refused: [...ASSOCIATION_PAIRS.flat()] });
    await expect(outlineOf(nothing.fetchImpl).list(new Map())).rejects.toThrow(
      "No object could be read from HubSpot. HubSpot refused to read the properties of contacts: the access token lacks the scope crm.objects.contacts.read",
    );
  });

  it("reads every page of a record's associations from the batch read, with the record's cursor", async () => {
    const fake = fakeHubSpot({
      records: { contacts: [1, 2, 3], emails: [11, 12, 13, 14, 15] },
      associations: { "contacts-emails": { 1: [12, 11], 2: [15, 11, 13, 12, 14], 3: [13] } },
    });
    const listing = await outlineOf(fake.fetchImpl).list(new Map());
    expect(listing.errors).toEqual([]);
    const found = (await lines(
      path.join(spoolDir(source.id), "associations/contacts-emails/from-1.ndjson"),
    )) as unknown as { from: string; to: { id: string }[] }[];
    expect(found.map((line) => [line.from, line.to.map((target) => target.id)])).toEqual([
      ["1", ["11", "12"]],
      ["2", ["11", "12", "13", "14", "15"]],
      ["3", ["13"]],
    ]);
    // Only the record with more pages is asked for again, with its cursor, at the batch endpoint.
    expect(
      fake.associationReads.filter((read) => read.pair === "contacts-emails").map((read) => read.inputs),
    ).toEqual([
      [{ id: "1" }, { id: "2" }, { id: "3" }],
      [{ id: "2", after: "2" }],
      [{ id: "2", after: "4" }],
    ]);
    expect(fake.calls.some((call) => call.startsWith("GET /crm/v4/objects/"))).toBe(false);
  });

  it("keeps a pair's folder when a batch answer of associations has errors it does not explain", async () => {
    const fake = fakeHubSpot({
      records: { contacts: [1, 2, 3], companies: [7], deals: [8] },
      associations: { "contacts-companies": { 1: [7] }, "contacts-deals": { 1: [8] } },
      associationErrors: {
        // Records HubSpot did not find, named in the error's context: explained.
        "contacts-deals": [
          {
            status: "error",
            category: "OBJECT_NOT_FOUND",
            subCategory: "crm.associations.NO_ASSOCIATIONS_FOUND",
            context: { fromObjectId: ["2", "3"] },
            message: "No deal is associated with contacts 2 and 3.",
          },
        ],
        // Anything else: the answer is incomplete.
        "contacts-companies": [
          { status: "error", category: "INTERNAL_ERROR", message: "Something went wrong" },
        ],
      },
    });
    const listing = await outlineOf(fake.fetchImpl).list(new Map());
    expect(listing.errors).toEqual([
      "HubSpot could not read the associations of contacts with companies completely",
    ]);
    const paths = listing.items.map((item) => item.path);
    expect(paths.some((file) => file.startsWith("associations/contacts-companies/from-"))).toBe(false);
    expect(listing.keep!("associations/contacts-companies/from-1.ndjson")).toBe(true);
    expect(paths).toContain("associations/contacts-deals/from-1.ndjson");
    expect(listing.keep!("associations/contacts-deals/from-1.ndjson")).toBe(false);
  });

  it("keeps a pair's folder when a 207 of associations leaves out a record it does not say it did not find", async () => {
    const fake = fakeHubSpot({
      records: { contacts: [1, 2, 3], deals: [8] },
      associations: { "contacts-deals": { 1: [8] } },
      // Contact 3 is neither answered nor named.
      associationErrors: {
        "contacts-deals": [
          { status: "error", category: "OBJECT_NOT_FOUND", context: { fromObjectId: ["2"] } },
        ],
      },
    });
    const listing = await outlineOf(fake.fetchImpl).list(new Map());
    expect(listing.errors).toEqual([
      "HubSpot could not read the associations of contacts with deals completely",
    ]);
    const paths = listing.items.map((item) => item.path);
    expect(paths.some((file) => file.startsWith("associations/contacts-deals/from-"))).toBe(false);
    expect(listing.keep!("associations/contacts-deals/from-1.ndjson")).toBe(true);
  });

  it("fails a pair when a record HubSpot is asked for again with its cursor is not found", async () => {
    const answers = [
      {
        status: 200,
        body: {
          status: "COMPLETE",
          results: [{ from: { id: "1" }, to: [{ toObjectId: 11 }], paging: { next: { after: "1" } } }],
        },
      },
      {
        status: 207,
        body: {
          status: "COMPLETE",
          results: [],
          errors: [{ status: "error", category: "OBJECT_NOT_FOUND", context: { fromObjectId: ["1"] } }],
        },
      },
    ];
    const fetchImpl = (async () => {
      const { status, body } = answers.shift()!;
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch;
    const client = new HubSpotClient("pat-eu1-token", new AbortController().signal, {
      fetchImpl,
      baseUrl: "https://api.hubapi.test",
      minIntervalMs: 0,
    });
    const used: unknown[] = [];
    await expect(
      client.associations("contacts", "emails", ["1"], async (found) => {
        used.push(found);
      }),
    ).rejects.toThrow("HubSpot could not read the associations of contacts with emails completely");
    expect(answers).toEqual([]);
    expect(used).toEqual([]);
  });

  it("keeps an object whose batch read leaves out records without saying they were not found", async () => {
    const fake = fakeHubSpot({
      records: { contacts: [1, 2, 3], companies: [7, 8], deals: [9] },
      dropped: {
        // A short answer, without an error.
        contacts: { ids: [2] },
        // An error that says "not exist" only in its message.
        companies: {
          ids: [8],
          error: {
            status: "error",
            category: "VALIDATION_ERROR",
            message: "Could not get some COMPANY objects, they may be deleted or not exist.",
          },
        },
      },
    });
    const listing = await outlineOf(fake.fetchImpl).list(new Map());
    expect(listing.errors).toEqual([
      "HubSpot did not send every record to read contacts",
      "HubSpot could not read companies completely",
    ]);
    const paths = listing.items.map((item) => item.path);
    expect(paths.some((file) => file.startsWith("contacts/") || file.startsWith("companies/"))).toBe(false);
    expect(listing.keep!("contacts/records-1.ndjson")).toBe(true);
    expect(listing.keep!("properties/companies.json")).toBe(true);
    expect(paths).toContain("deals/records-9.ndjson");
  });

  it("reads the sensitive properties, and warns when the key may not read a tier", async () => {
    const fake = fakeHubSpot({
      records: { contacts: [1, 2] },
      sensitive: [
        { object: "contacts", tier: "sensitive", names: ["passport_number"] },
        { object: "contacts", tier: "highly_sensitive", names: ["health_note"], refused: true },
      ],
    });
    const listing = await outlineOf(fake.fetchImpl).list(new Map());
    expect(listing.errors).toEqual([]);
    expect(listing.warnings).toEqual([
      "HubSpot refused to read the highly sensitive properties of contacts: the access token lacks the scope crm.objects.contacts.highly_sensitive.read; the export leaves out their values",
    ]);
    // Every definition is saved, also of the tier the key may not read.
    const definitions = JSON.parse(
      String(listing.items.find((item) => item.path === "properties/contacts.json")!.content),
    ) as { name: string }[];
    expect(definitions.map((definition) => definition.name)).toEqual([
      "email",
      "firstname",
      "health_note",
      "hs_object_id",
      "lastname",
      "passport_number",
    ]);
    const records = await lines(path.join(spoolDir(source.id), "contacts/records-1.ndjson"));
    expect(records.map((record) => record.properties.passport_number)).toEqual([
      "passport_number-1",
      "passport_number-2",
    ]);
    expect(records.some((record) => "health_note" in record.properties)).toBe(false);
  });

  it("saves the association types and labels of both directions of each pair", async () => {
    const fake = fakeHubSpot({
      records: { contacts: [1], companies: [7] },
      labels: {
        "contacts-companies": [
          { category: "USER_DEFINED", typeId: 28, label: "Decision maker" },
          { category: "HUBSPOT_DEFINED", typeId: 1, label: "Primary" },
        ],
        "companies-contacts": [
          { category: "USER_DEFINED", typeId: 27, label: "Decision maker" },
          { category: "HUBSPOT_DEFINED", typeId: 2, label: "Primary" },
        ],
        "contacts-contacts": [{ category: "USER_DEFINED", typeId: 40, label: "Colleague" }],
      },
    });
    const listing = await outlineOf(fake.fetchImpl).list(new Map());
    const content = (file: string) =>
      JSON.parse(String(listing.items.find((item) => item.path === file)!.content)) as unknown;
    expect(content("associations/contacts-companies/labels.json")).toEqual({
      "contacts-companies": [
        { category: "HUBSPOT_DEFINED", typeId: 1, label: "Primary" },
        { category: "USER_DEFINED", typeId: 28, label: "Decision maker" },
      ],
      "companies-contacts": [
        { category: "HUBSPOT_DEFINED", typeId: 2, label: "Primary" },
        { category: "USER_DEFINED", typeId: 27, label: "Decision maker" },
      ],
    });
    expect(content("associations/contacts-contacts/labels.json")).toEqual({
      "contacts-contacts": [{ category: "USER_DEFINED", typeId: 40, label: "Colleague" }],
    });
    expect(fake.calls).toContain("GET /crm/v4/associations/companies/contacts/labels");
  });

  it("reads associations in batches of 1,000, and keeps a pair HubSpot refuses without trying smaller batches", async () => {
    const contacts = Array.from({ length: 1001 }, (_, index) => index + 1);
    const fake = fakeHubSpot({
      records: { contacts, companies: [7] },
      associations: { "contacts-companies": { 1: [7], 1001: [7] } },
      badRequest: ["contacts-contacts"],
    });
    const listing = await outlineOf(fake.fetchImpl).list(new Map());
    const sizes = (pair: string) =>
      fake.associationReads.filter((read) => read.pair === pair).map((read) => read.inputs.length);
    expect(sizes("contacts-companies")).toEqual([1000, 1]);
    expect(sizes("contacts-contacts")).toEqual([1000]);
    expect(listing.errors).toEqual([
      "HubSpot answered HTTP 400 to read the associations of contacts with contacts",
    ]);
    expect(listing.keep!("associations/contacts-contacts/from-1.ndjson")).toBe(true);
    expect(listing.items.map((item) => item.path)).toContain("associations/contacts-companies/from-1.ndjson");
  });

  it("writes every byte of a spool file, also when a write takes fewer bytes than it was given", async () => {
    const actual = await vi.importActual<typeof FsPromises>("node:fs/promises");
    vi.mocked(open).mockImplementation((async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      return new Proxy(handle, {
        get(target, key) {
          if (key === "write") {
            // At most 7 bytes at a time.
            return (data: string | Uint8Array, offset = 0, length?: number) => {
              const bytes = typeof data === "string" ? Buffer.from(data) : data;
              return target.write(bytes, offset, Math.min(length ?? bytes.length - offset, 7));
            };
          }
          const value: unknown = Reflect.get(target, key);
          return typeof value === "function"
            ? (value as (...rest: unknown[]) => unknown).bind(target)
            : value;
        },
      });
    }) as typeof open);
    try {
      const listing = await outlineOf(fakeHubSpot({ records: { contacts: [1, 2, 3] } }).fetchImpl).list(
        new Map(),
      );
      const item = listing.items.find((entry) => entry.path === "contacts/records-1.ndjson")!;
      const written = await readFile(path.join(spoolDir(source.id), item.path));
      expect((await lines(path.join(spoolDir(source.id), item.path))).map((record) => record.id)).toEqual([
        "1",
        "2",
        "3",
      ]);
      expect(item.size).toBe(written.length);
      expect(item.version).toBe(createHash("sha256").update(written).digest("hex"));
    } finally {
      vi.mocked(open).mockImplementation(actual.open);
    }
  });

  it("moves the files it is asked for from the spool into the copy, and removes the spool when closed", async () => {
    const fake = fakeHubSpot({ records: { contacts: [1, 2], companies: [7] } });
    const outline = outlineOf(fake.fetchImpl);
    const listing = await outline.list(new Map());
    const contacts = listing.items.find((item) => item.path === "contacts/records-1.ndjson")!;
    const spooled = await readFile(path.join(spoolDir(source.id), contacts.path), "utf8");
    const missing = { ...contacts, path: "contacts/records-99.ndjson" };
    expect(await outline.fetch([contacts, missing], root)).toEqual([
      { path: missing.path, message: "not in this run's export" },
    ]);
    // Only what was asked for is in the copy.
    expect((await readdir(root, { recursive: true })).sort()).toEqual([
      "contacts",
      "contacts/records-1.ndjson",
    ]);
    expect(await readFile(path.join(root, contacts.path), "utf8")).toBe(spooled);

    // A new list starts with an empty spool.
    await writeFile(path.join(spoolDir(source.id), "contacts/records-99.ndjson"), "left over\n");
    await outline.list(new Map());
    expect(await readdir(path.join(spoolDir(source.id), "contacts"))).toEqual(["records-1.ndjson"]);
    await outline.close!();
    await expect(stat(spoolDir(source.id))).rejects.toThrow();
  });

  it("tests the token with the account and one contact", async () => {
    const fake = fakeHubSpot({ records: { contacts: [1] } });
    const options = { fetchImpl: fake.fetchImpl, baseUrl: "https://api.hubapi.test" };
    expect(await testHubSpot(source, options)).toEqual({
      ok: true,
      message: "HubSpot answers for account 4711. Contacts can be read.",
      items: null,
      bytes: null,
      freeBytes: null,
    });
    const refused = fakeHubSpot({ records: { contacts: [1] }, refused: ["contacts"] });
    expect(await testHubSpot(source, { ...options, fetchImpl: refused.fetchImpl })).toMatchObject({
      ok: false,
      message: "HubSpot refused to list contacts: the access token lacks the scope crm.objects.contacts.read",
    });
  });

  it("holds back the requests already waiting for their turn when HubSpot answers 429", async () => {
    const clock = virtualClock();
    const sent: number[] = [];
    const fetchImpl = (async () => {
      sent.push(clock.now());
      return sent.length === 1
        ? new Response(JSON.stringify({ status: "error", policyName: "TEN_SECONDLY_ROLLING" }), {
            status: 429,
            headers: { "retry-after": "2" },
          })
        : new Response(JSON.stringify({ results: [] }));
    }) as typeof fetch;
    const client = new HubSpotClient("pat-eu1-token", new AbortController().signal, {
      fetchImpl,
      baseUrl: "https://api.hubapi.test",
      minIntervalMs: 100,
      now: clock.now,
      delay: clock.delay,
    });
    await clock.run(
      Promise.all([1, 2, 3].map((n) => client.json(`/crm/v3/pipelines/deals?n=${n}`, "read the pipelines"))),
    );
    // The first request got the 429 at 0; the two waiting for 100 and 200 wait for its end too.
    expect(sent).toEqual([0, 2000, 2100, 2200]);
  });

  it("holds back the other requests from a 429's headers on, also while its body is slow", async () => {
    const clock = virtualClock();
    const sent: number[] = [];
    const fetchImpl = (async () => {
      sent.push(clock.now());
      if (sent.length > 1) return new Response(JSON.stringify({ results: [] }));
      // The body comes 500 ms after the headers.
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          await clock.delay(500);
          controller.enqueue(
            new TextEncoder().encode(JSON.stringify({ policyName: "TEN_SECONDLY_ROLLING" })),
          );
          controller.close();
        },
      });
      return new Response(body, { status: 429, headers: { "retry-after": "2" } });
    }) as typeof fetch;
    const client = new HubSpotClient("pat-eu1-token", new AbortController().signal, {
      fetchImpl,
      baseUrl: "https://api.hubapi.test",
      minIntervalMs: 100,
      now: clock.now,
      delay: clock.delay,
    });
    await clock.run(
      Promise.all([1, 2, 3].map((n) => client.json(`/crm/v3/pipelines/deals?n=${n}`, "read the pipelines"))),
    );
    // Not at 100 and 200, while the 429's body was still coming.
    expect(sent).toEqual([0, 2000, 2100, 2200]);
  });

  it("looks for a 429 right before it sends, also when its wait ends with the 429's answer", async () => {
    // Request 1's 429 and the end of request 2's wait come at the same moment.
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    let time = 0;
    let opened = false;
    const sent: number[] = [];
    const fetchImpl = (async () => {
      sent.push(time);
      if (sent.length > 1) return new Response(JSON.stringify({ results: [] }));
      await gate;
      return new Response(JSON.stringify({ policyName: "TEN_SECONDLY_ROLLING" }), {
        status: 429,
        headers: { "retry-after": "2" },
      });
    }) as typeof fetch;
    const client = new HubSpotClient("pat-eu1-token", new AbortController().signal, {
      fetchImpl,
      baseUrl: "https://api.hubapi.test",
      minIntervalMs: 100,
      now: () => time,
      delay: async (ms) => {
        if (opened) time += ms;
        else await gate;
      },
    });
    const work = Promise.all(
      [1, 2].map((n) => client.json(`/crm/v3/pipelines/deals?n=${n}`, "read the pipelines")),
    );
    await new Promise((resolve) => setImmediate(resolve));
    time = 100;
    opened = true;
    open();
    await work;
    // Not at 100: the 429 came before request 2 was sent.
    expect(sent[1]).toBeGreaterThanOrEqual(2100);
  });

  it("reads the scopes of a refusal, and nothing else of it", () => {
    expect(
      missingScopes({
        errors: [{ context: { requiredGranularScopes: ["crm.objects.deals.read", "<script>"] } }],
      }),
    ).toEqual(["crm.objects.deals.read"]);
    expect(missingScopes({ message: "no" })).toEqual([]);
  });
});
