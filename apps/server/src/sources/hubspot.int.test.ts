import path from "node:path";
import { text } from "node:stream/consumers";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_RETENTION } from "@backup/shared/api/schedule";
import { getDb } from "../db/client";
import { runs, sources } from "../db/schema";
import { dumpSnapshot } from "../restic/restic";
import { openRepository } from "../target/target";
import { createUser, request, resetDatabase, setUpTarget } from "../test/helpers";
import { executeNext } from "../worker/execute";
import * as hubspot from "./hubspot";
import { stagingDir } from "./outline";
import { getSourceRow } from "./service";

vi.mock("../auth/resolve", () => import("../test/resolve-mock"));

beforeEach(resetDatabase);
afterEach(() => vi.restoreAllMocks());

it("keeps a legacy HubSpot source's memberships through a denied read and an opt-out", async () => {
  const admin = await createUser({ isSuperadmin: true });
  const userId = admin.id;
  await setUpTarget(admin);
  const input = {
    kind: "hubspot",
    name: "CRM",
    schedule: { type: "daily", time: "02:00" },
    retention: DEFAULT_RETENTION,
  };
  const created = await request("POST", "/api/v1/sources", {
    userId,
    body: { ...input, secrets: { accessToken: "example-service-key-1234" } },
  });
  expect(created.status).toBe(201);
  expect(created.body.source.config).toEqual({
    accessTokenHint: "…1234",
    segments: false,
    marketingEvents: false,
  });
  const id = created.body.source.id as string;
  const url = `/api/v1/sources/${id}`;
  const db = getDb();
  const edit = (config: unknown) => request("PUT", url, { userId, body: { ...input, config } });
  expect((await edit({ segments: "false" })).status).toBe(422);
  expect((await edit({ segments: true })).status).toBe(200);
  expect((await edit({})).status).toBe(200);
  expect((await getSourceRow(db, id)).config).toEqual({ segments: true, marketingEvents: false });

  expect((await edit({ marketingEvents: true })).status).toBe(200);

  let denied = false;
  let segmentReads = 0;
  let eventReads = 0;
  const original = hubspot.hubspotOutline;
  vi.spyOn(hubspot, "hubspotOutline").mockImplementation((source, options) =>
    original(source, {
      ...options,
      minIntervalMs: 0,
      fetchImpl: async (input) => {
        const { pathname } = new URL(String(input));
        if (pathname === "/account-info/v3/details") return Response.json({ portalId: 4711 });
        if (pathname === "/marketing/marketing-events/v3") eventReads++;
        if (pathname === "/crm/v3/lists/search") {
          segmentReads++;
          if (denied) return new Response(null, { status: 403 });
          return Response.json({ lists: [{ listId: "1" }], total: 1, hasMore: false });
        }
        if (pathname === "/crm/v3/lists/1")
          return Response.json({
            list: { listId: "1", name: "Workshop", objectTypeId: "0-1", processingType: "MANUAL" },
          });
        if (pathname === "/crm/v3/lists/1/memberships")
          return Response.json({ results: [{ recordId: "42" }] });
        return Response.json({ results: [] });
      },
    }),
  );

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

  // Sources created before the switches had no config, even after exporting segments.
  await db.update(sources).set({ config: {} }).where(eq(sources.id, id));
  denied = true;
  const upgraded = await backup();
  expect(upgraded.status).toBe("warning");
  // The earlier export counted zero events, so there was no event folder.
  expect((await getSourceRow(db, id)).config).toEqual({ segments: true, marketingEvents: true });
  expect((await edit({ segments: false, marketingEvents: false })).status).toBe(200);
  const disabled = await backup();
  expect(disabled.status).toBe("succeeded");
  // A CRM-only export has the same missing counts as one from before
  // segments and events existed. Upgrading it must not try either API.
  await db.update(sources).set({ config: {} }).where(eq(sources.id, id));
  expect((await backup()).status).toBe("succeeded");
  expect((await getSourceRow(db, id)).config).toEqual({ segments: false, marketingEvents: false });
  expect(segmentReads).toBe(2);
  expect(eventReads).toBe(2);

  const repository = await openRepository(db);
  const restore = async (snapshotId: string, file: string) => {
    const dump = dumpSnapshot(repository, { snapshotId, path: path.join(stagingDir(id), file) });
    const [content] = await Promise.all([text(dump.stream), dump.done]);
    return JSON.parse(content) as unknown;
  };
  for (const run of [first, upgraded]) {
    expect(await restore(run.snapshotId!, "segments/1/members-42.ndjson")).toMatchObject({ recordId: "42" });
  }
  expect(await restore(disabled.snapshotId!, "export.json")).not.toHaveProperty("segments");
}, 60_000);
