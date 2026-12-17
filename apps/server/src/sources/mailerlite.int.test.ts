import path from "node:path";
import { text } from "node:stream/consumers";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_RETENTION } from "@backup/shared/api/schedule";
import { sourceSchema } from "@backup/shared/api/sources";
import { getDb } from "../db/client";
import { runs } from "../db/schema";
import { dumpSnapshot, listSnapshots, sourceTag } from "../restic/restic";
import { openRepository } from "../target/target";
import { createUser, request, resetDatabase, setUpTarget } from "../test/helpers";
import { executeNext } from "../worker/execute";
import { stagingDir } from "./outline";
import { getSourceRow } from "./service";

vi.mock("../auth/resolve", () => import("../test/resolve-mock"));

beforeEach(resetDatabase);
afterEach(() => vi.restoreAllMocks());

it("saves MailerLite credentials, restores an opted-out subscriber and publishes nothing after a page fails", async () => {
  const admin = await createUser({ isSuperadmin: true });
  const userId = admin.id;
  await setUpTarget(admin);
  const input = {
    kind: "mailerlite",
    name: "Newsletter",
    schedule: { type: "daily", time: "02:00" },
    retention: DEFAULT_RETENTION,
  };
  const create = (accessToken?: string) =>
    request("POST", "/api/v1/sources", { userId, body: { ...input, secrets: { accessToken } } });
  expect((await create()).status).toBe(422);
  expect((await create("broken\ntoken")).status).toBe(422);
  const token = "example-api-token-1234";
  const created = await create(token);
  expect(created.status).toBe(201);
  expect(created.body.source.config).toEqual({ accessTokenHint: "…1234" });
  expect(JSON.stringify(created.body)).not.toContain(token);
  const id = created.body.source.id as string;
  const url = `/api/v1/sources/${id}`;
  const db = getDb();
  const encrypted = (await getSourceRow(db, id)).secrets.accessToken;
  expect(encrypted).toMatch(/^v1:/);
  expect((await request("PUT", url, { userId, body: input })).status).toBe(200);
  expect((await getSourceRow(db, id)).secrets.accessToken).toBe(encrypted);

  const subscriber = {
    id: "31986843064993537",
    email: "reader@example.org",
    status: "unsubscribed",
    unsubscribed_at: "2026-01-03 14:25:00",
    fields: { city: "London" },
    groups: [{ id: "77" }],
  };
  let fail = false;
  const original = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const target = new URL(String(input));
    if (target.origin !== "https://connect.mailerlite.com") return original(input, init);
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${token}`)
      return new Response(null, { status: 401 });
    if (target.pathname === "/api/subscribers") {
      if (target.searchParams.get("limit") === "0") return Response.json({ total: 1 });
      if (target.searchParams.has("cursor")) return new Response(subscriber.email, { status: 403 });
      return Response.json({ data: [subscriber], meta: { next_cursor: fail ? "more" : null } });
    }
    const data = target.pathname === "/api/groups" ? [{ id: "77", name: "Updates" }] : [];
    return Response.json({ data, meta: { current_page: 1, last_page: 1, total: data.length } });
  });

  expect((await request("POST", url + "/test", { userId })).body).toMatchObject({ ok: true, items: 1 });
  const backup = async () => {
    const queued = await request("POST", url + "/run", { userId });
    expect(queued.status).toBe(202);
    expect(await executeNext(db)).toBe(true);
    const [run] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, queued.body.id as string));
    return run!;
  };
  const first = await backup();
  expect(first).toMatchObject({ status: "succeeded", error: null });
  const saved = await request("GET", url, { userId });
  expect(sourceSchema.parse(saved.body).lastRun?.sourceKind).toBe("mailerlite");
  const repository = await openRepository(db);
  const dump = dumpSnapshot(repository, {
    snapshotId: first.snapshotId!,
    path: path.join(stagingDir(id), `subscribers/records-${subscriber.id}.ndjson`),
  });
  const [content] = await Promise.all([text(dump.stream), dump.done]);
  expect(JSON.parse(content)).toEqual(subscriber);

  fail = true;
  expect(await backup()).toMatchObject({
    status: "failed",
    error: "MailerLite refused access. Check the API token.",
  });
  expect(await listSnapshots(repository, sourceTag(id))).toHaveLength(1);
});
