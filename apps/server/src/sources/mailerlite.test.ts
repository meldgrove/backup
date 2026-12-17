import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encryptSecret } from "../core/crypto";
import { spoolDir } from "./export-spool";
import { mailerliteOutline, testMailerLite } from "./mailerlite";
import { removeOutline, stagingDir } from "./outline";
import type { SourceRow } from "./service";

const token = "example-test-token";
const source = { id: randomUUID(), secrets: { accessToken: encryptSecret(token) } } as unknown as SourceRow;
const statuses = ["active", "unsubscribed", "unconfirmed", "bounced", "junk"];
const subscribers = statuses.map((status, index) => ({
  id: `3198684306499353${index}`,
  status,
  email: `reader${index}@example.org`,
  fields: { city: "London", joined: null },
  groups: index === 0 ? [] : [{ id: "77", name: "Updates" }],
}));
const definitions = (data: unknown[] = [], page = 1, total = data.length, last = 1) =>
  Response.json({ data, meta: { current_page: page, last_page: last, total } });
const page = (data: unknown[], next: string | null = null) =>
  Response.json({ data, meta: { next_cursor: next } });

const outline = (fetchImpl: typeof fetch, log = vi.fn(async (_line: string) => {})) =>
  mailerliteOutline(source, {
    fetchImpl,
    signal: new AbortController().signal,
    delay: async () => undefined,
    log,
  });

afterEach(() => removeOutline(source.id));

describe("MailerLite", () => {
  it("reads every page, preserves long IDs, and requests segment members in every status", async () => {
    const calls: URL[] = [];
    const log = vi.fn(async (_line: string) => {});
    const backup = outline(async (input) => {
      const url = new URL(String(input));
      calls.push(url);
      const query = url.searchParams;
      switch (url.pathname) {
        case "/api/fields":
          return query.get("page") === "1"
            ? definitions([{ id: "1", name: "City", type: "text", key: "city" }], 1, 2, 2)
            : definitions([{ id: "2", name: "Joined", type: "date", key: "joined" }], 2, 2, 2);
        case "/api/groups":
          return definitions([{ id: "77", name: "Updates" }]);
        case "/api/segments":
          return definitions([
            { id: "92", name: "All readers" },
            { id: "93", name: "Empty" },
          ]);
        case "/api/subscribers":
          return query.get("cursor") === "next+page"
            ? page(subscribers.slice(2))
            : page(subscribers.slice(0, 2), "next+page");
        case "/api/segments/92/subscribers": {
          const status = query.get("filter[status]");
          if (status === "active" && !query.has("cursor")) return page([{ id: "5", status }], "more");
          return page(subscribers.filter((row) => row.status === status));
        }
        case "/api/segments/93/subscribers":
          return page([]);
        default:
          return new Response(null, { status: 404 });
      }
    }, log);
    const { items } = await backup.list(new Map());
    const subscriberCalls = calls.filter((url) => url.pathname === "/api/subscribers");
    expect(subscriberCalls).toHaveLength(2);
    for (const url of subscriberCalls) {
      expect(url.searchParams.get("include")).toBe("groups");
      expect(url.searchParams.get("filter[status]")).toBe(statuses.join(","));
      expect(url.searchParams.get("sort")).toBe("id");
    }
    const root = stagingDir(source.id);
    expect(
      await backup.fetch(
        items.filter((item) => item.content === undefined),
        root,
      ),
    ).toEqual([]);
    await backup.close!();
    await expect(stat(spoolDir(source.id))).rejects.toMatchObject({ code: "ENOENT" });
    const read = async (file: string) =>
      (await readFile(path.join(root, file), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as unknown);
    expect(await read(`subscribers/records-${subscribers[0]!.id}.ndjson`)).toEqual(
      subscribers.map((row) => ({ ...row, groups: row.groups.map(({ id }) => ({ id })) })),
    );
    for (const { id, status } of subscribers) {
      const active = status === "active";
      expect(await read(`segments/92/${status}-${active ? "5" : id}.ndjson`)).toEqual([
        ...(active ? [{ id: "5", status }] : []),
        { id, status },
      ]);
    }
    const json = (file: string) =>
      JSON.parse(String(items.find((item) => item.path === file)?.content)) as unknown;
    expect(json("fields.json")).toEqual([
      { id: "1", name: "City", type: "text", key: "city" },
      { id: "2", name: "Joined", type: "date", key: "joined" },
    ]);
    expect(json("groups.json")).toEqual([{ id: "77", name: "Updates" }]);
    expect(json("segments.json")).toEqual([
      { id: "92", name: "All readers" },
      { id: "93", name: "Empty" },
    ]);
    expect(JSON.stringify(log.mock.calls)).not.toContain("example.org");
  });

  it.each([
    ["a missing cursor", () => Response.json({ data: [], meta: {} })],
    ["a repeated cursor", () => page(subscribers, "same")],
    ["a subscriber missing its groups", () => page([{ ...subscribers[0], groups: undefined }])],
  ] as const)("fails the listing on %s", async (_, answer) => {
    const backup = outline(async (url) =>
      new URL(String(url)).pathname === "/api/subscribers" ? answer() : definitions(),
    );
    await expect(backup.list(new Map())).rejects.toThrow("incomplete or unexpected");
  });

  it("refuses unsafe segment IDs and truncated lists", async () => {
    for (const reply of [definitions([{ id: "../5", name: "Bad" }]), definitions([], 1, 10)]) {
      const backup = outline(async (url) =>
        new URL(String(url)).pathname === "/api/segments" ? reply : definitions(),
      );
      await expect(backup.list(new Map())).rejects.toThrow("incomplete or unexpected");
    }
  });

  it("respects Retry-After, sends the token only in the header and hides upstream errors", async () => {
    const delay = vi.fn(async (_ms: number) => {});
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "119" } }))
      .mockResolvedValueOnce(Response.json({ total: 17 }))
      .mockResolvedValueOnce(new Response(token, { status: 401 }));
    expect(await testMailerLite(source, { fetchImpl, delay })).toMatchObject({ ok: true, items: 17 });
    expect(delay).toHaveBeenCalledWith(119000);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe("https://connect.mailerlite.com/api/subscribers?limit=0");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`);
    const refused = await testMailerLite(source, { fetchImpl, delay });
    expect(refused).toMatchObject({ ok: false, items: null });
    expect(refused.message).not.toContain(token);
  });
});
