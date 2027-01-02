import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_RETENTION } from "@backup/shared/api/schedule";
import { getDb } from "../db/client";
import { runs, sources } from "../db/schema";
import { backupOutlineDirectory, listSnapshots, sourceTag } from "../restic/restic";
import { openRepository } from "../target/target";
import { forgetDeletedSources } from "../worker/maintenance";
import { createUser, request, resetDatabase, setUpTarget, testApp } from "../test/helpers";

vi.mock("../auth/resolve", () => import("../test/resolve-mock"));

const schedule = { type: "daily", time: "02:00" };
const KEY = JSON.stringify({
  type: "service_account",
  client_email: "backup@example-project.iam.gserviceaccount.com",
  client_id: "1234567890",
  private_key: "-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n",
});

describe("sources", () => {
  beforeEach(resetDatabase);

  it("keeps operational access for admins and hides settings, credentials and audit events", async () => {
    const superadmin = await createUser({ isSuperadmin: true });
    const normal = await createUser();
    const userId = normal.id;
    const created = await request("POST", "/api/v1/sources", {
      userId: superadmin.id,
      body: { kind: "app", name: "Tickets", schedule, retention: DEFAULT_RETENTION },
    });
    expect(created.status).toBe(201);
    const id = created.body.source.id as string;
    for (const [method, path] of [
      ["GET", "audit"],
      ["GET", "target"],
      ["GET", "target/recovery-kit"],
      ["GET", "notifications"],
      ["PUT", "notifications"],
      ["POST", "sources"],
      ["PUT", "sources/" + id],
      ["DELETE", "sources/" + id],
      ["POST", "sources/" + id + "/token"],
      ["POST", "sources/" + id + "/test"],
      ["GET", "switcher/settings"],
      ["POST", "switcher"],
    ] as const) {
      const response = await request(method, "/api/v1/" + path, { userId });
      expect(response.status, path).toBe(403);
    }
    const dashboard = await request("GET", "/api/v1/dashboard", { userId });
    expect(dashboard.body.target).toBeNull();
    const list = await request("GET", "/api/v1/sources", { userId });
    const source = await request("GET", "/api/v1/sources/" + id, { userId });
    for (const item of [dashboard.body.sources[0], list.body.items[0], source.body]) {
      expect(item).toMatchObject({ id, name: "Tickets", agent: null, config: null });
    }
    expect((await request("GET", "/api/v1/runs", { userId })).status).toBe(200);
  });

  it("shows each source's newest run and newest finished run, and logs only on the run's page", async () => {
    const admin = await createUser({ isSuperadmin: true });
    const ids: string[] = [];
    for (const name of ["Tickets", "Wiki", "New"]) {
      const created = await request("POST", "/api/v1/sources", {
        userId: admin.id,
        body: { kind: "app", name, schedule, retention: DEFAULT_RETENTION },
      });
      ids.push(created.body.source.id as string);
    }
    const run = (source: number, status: string, minute: number) => ({
      kind: "backup",
      sourceId: ids[source]!,
      trigger: "schedule",
      status,
      queuedAt: new Date(Date.UTC(2026, 10, 1, 2, minute)),
      log: [`line of ${minute}`],
    });
    const saved = await getDb()
      .insert(runs)
      .values([
        run(0, "succeeded", 1),
        run(0, "failed", 2),
        run(0, "cancelled", 3),
        run(0, "running", 4),
        run(1, "warning", 5),
      ])
      .returning({ id: runs.id });
    const list = await request("GET", "/api/v1/sources", { userId: admin.id });
    const shown = ids.map((id) => list.body.items.find((item: { id: string }) => item.id === id));
    expect(shown.map((item) => [item.lastRun?.id, item.lastFinishedRun?.id])).toEqual([
      [saved[3]!.id, saved[1]!.id],
      [saved[4]!.id, saved[4]!.id],
      [undefined, undefined],
    ]);
    const history = await request("GET", "/api/v1/runs", { userId: admin.id });
    expect(history.body.items.map((item: { id: string }) => item.id)).toEqual(
      saved.map((item) => item.id).reverse(),
    );
    expect(JSON.stringify([list.body, history.body])).not.toContain("line of");
    const page = await request("GET", `/api/v1/runs/${saved[0]!.id}`, { userId: admin.id });
    expect(page.body).toMatchObject({ sourceName: "Tickets", status: "succeeded", log: ["line of 1"] });
  });

  it("keeps a custom retention and reads one saved before the last and hourly counts as 0", async () => {
    const admin = await createUser({ isSuperadmin: true });
    const retention = { last: 5, hourly: 24, daily: 7, weekly: 0, monthly: 0, yearly: 0 };
    const created = await request("POST", "/api/v1/sources", {
      userId: admin.id,
      body: { kind: "app", name: "Tickets", schedule: { type: "hourly", every: 1, minute: 0 }, retention },
    });
    expect(created.status).toBe(201);
    expect(created.body.source.retention).toEqual(retention);
    const id = created.body.source.id as string;

    // A body without them (an earlier command line script) keeps 0 of each.
    const earlierBody = { daily: 14, weekly: 8, monthly: 12, yearly: 0 };
    const changed = await request("PUT", `/api/v1/sources/${id}`, {
      userId: admin.id,
      body: { kind: "app", name: "Tickets", schedule, retention: earlierBody },
    });
    expect(changed.status).toBe(200);
    expect(changed.body.retention).toEqual(DEFAULT_RETENTION);

    // A row the previous version saved has neither.
    await getDb().update(sources).set({ retention: earlierBody }).where(eq(sources.id, id));
    const read = await request("GET", `/api/v1/sources/${id}`, { userId: admin.id });
    expect(read.body.retention).toEqual(DEFAULT_RETENTION);

    const nothing = await request("PUT", `/api/v1/sources/${id}`, {
      userId: admin.id,
      body: {
        kind: "app",
        name: "Tickets",
        schedule,
        retention: { last: 0, hourly: 0, daily: 0, weekly: 0, monthly: 0, yearly: 0 },
      },
    });
    expect(nothing.status).toBe(422);
    expect(nothing.body.error.fields).toHaveProperty(["retention.daily"]);
  });

  it("checks each kind's settings and never answers with secrets", async () => {
    const admin = await createUser({ isSuperadmin: true });
    const badKey = await request("POST", "/api/v1/sources", {
      userId: admin.id,
      body: {
        kind: "google_drive",
        name: "Shared drive",
        schedule,
        retention: DEFAULT_RETENTION,
        config: {
          subject: "backup@example.org",
          scope: { type: "shared_drive", driveId: "0ABCdefGHIjklMNOpq" },
        },
        secrets: { serviceAccountKey: "{}" },
      },
    });
    expect(badKey.status).toBe(422);
    expect(badKey.body.error.fields).toHaveProperty(["secrets.serviceAccountKey"]);

    const drive = await request("POST", "/api/v1/sources", {
      userId: admin.id,
      body: {
        kind: "google_drive",
        name: "Shared drive",
        schedule,
        retention: DEFAULT_RETENTION,
        config: {
          subject: "backup@example.org",
          scope: { type: "shared_drive", driveId: "0ABCdefGHIjklMNOpq" },
        },
        secrets: { serviceAccountKey: KEY },
      },
    });
    expect(drive.status).toBe(201);
    expect(drive.body.token).toBeNull();
    expect(drive.body.source.config).toMatchObject({
      serviceAccountEmail: "backup@example-project.iam.gserviceaccount.com",
      serviceAccountClientId: "1234567890",
    });
    expect(JSON.stringify(drive.body)).not.toContain("PRIVATE KEY");
    expect(drive.body.source).toMatchObject({ status: "never", enabled: true });
    expect(drive.body.source.nextRunAt).not.toBeNull();

    const noSecret = await request("POST", "/api/v1/sources", {
      userId: admin.id,
      body: {
        kind: "personio",
        name: "People",
        schedule,
        retention: DEFAULT_RETENTION,
        config: { clientId: "papi-client" },
      },
    });
    expect(noSecret.status).toBe(422);
    expect(noSecret.body.error.fields).toHaveProperty(["secrets.clientSecret"]);

    const personio = await request("POST", "/api/v1/sources", {
      userId: admin.id,
      body: {
        kind: "personio",
        name: "People",
        schedule,
        retention: DEFAULT_RETENTION,
        config: { clientId: "papi-client" },
        secrets: { clientSecret: "papi-secret-1234" },
      },
    });
    expect(personio.body.source.config).toEqual({
      baseUrl: "https://api.personio.de",
      clientId: "papi-client",
      documents: true,
      clientSecretHint: "…1234",
    });
    // A change without the secret keeps it; pausing clears the next run.
    const paused = await request("PUT", `/api/v1/sources/${personio.body.source.id}`, {
      userId: admin.id,
      body: {
        kind: "personio",
        name: "People (HR)",
        enabled: false,
        schedule: { type: "weekly", day: 1, time: "03:15" },
        retention: { daily: 7, weekly: 4, monthly: 6, yearly: 1 },
        config: { clientId: "papi-client", documents: false },
        secrets: { clientSecret: "" },
      },
    });
    expect(paused.status).toBe(200);
    expect(paused.body).toMatchObject({
      name: "People (HR)",
      status: "paused",
      nextRunAt: null,
      config: { documents: false, clientSecretHint: "…1234" },
    });
    const kindChange = await request("PUT", `/api/v1/sources/${personio.body.source.id}`, {
      userId: admin.id,
      body: { kind: "app", name: "X", schedule, retention: DEFAULT_RETENTION },
    });
    expect(kindChange.status).toBe(422);
  });

  it("saves the files a source skips, and reads none for a source saved before", async () => {
    const admin = await createUser({ isSuperadmin: true });
    const skip = {
      videos: true,
      fileTypes: [".PSD"],
      folders: ["Marketing / Raw footage"],
      largerThan: 1024,
    };
    const s3 = await request("POST", "/api/v1/sources", {
      userId: admin.id,
      body: {
        kind: "s3_bucket",
        name: "Media",
        schedule,
        retention: DEFAULT_RETENTION,
        config: {
          endpoint: "https://s3.example.org",
          region: "",
          bucket: "media",
          prefix: "",
          accessKeyId: "MEDIAREAD",
          skip,
        },
        secrets: { secretAccessKey: "media-secret" },
      },
    });
    expect(s3.status).toBe(201);
    expect(s3.body.source.config.skip).toEqual({
      videos: true,
      fileTypes: ["psd"],
      folders: ["Marketing/Raw footage"],
      largerThan: 1024,
    });
    const badFolder = await request("PUT", `/api/v1/sources/${s3.body.source.id}`, {
      userId: admin.id,
      body: { ...s3.body.source, config: { ...s3.body.source.config, skip: { folders: ["ok", "a/../b"] } } },
    });
    expect(badFolder.status).toBe(422);
    expect(badFolder.body.error.fields).toHaveProperty(["config.skip.folders.1"]);

    const notion = await request("POST", "/api/v1/sources", {
      userId: admin.id,
      body: {
        kind: "notion",
        name: "Wiki",
        schedule,
        retention: DEFAULT_RETENTION,
        config: { skip: { videos: true, fileTypes: ["zip"] } },
        secrets: { token: "ntn_example_1234" },
      },
    });
    expect(notion.body.source.config).toEqual({
      skip: { videos: true, fileTypes: ["zip"] },
      tokenHint: "…1234",
    });

    // Rows the previous version saved have no settings for it: they skip nothing.
    await getDb().update(sources).set({ config: {} }).where(eq(sources.id, notion.body.source.id));
    const { skip: _, ...before } = s3.body.source.config as Record<string, unknown>;
    await getDb().update(sources).set({ config: before }).where(eq(sources.id, s3.body.source.id));
    const list = await request("GET", "/api/v1/sources", { userId: admin.id });
    const byName = Object.fromEntries(
      (list.body.items as { name: string; config: { skip: unknown } }[]).map((item) => [item.name, item]),
    );
    expect(byName.Wiki!.config.skip).toEqual({ videos: false, fileTypes: [] });
    expect(byName.Media!.config.skip).toEqual({
      videos: false,
      fileTypes: [],
      folders: [],
      largerThan: null,
    });
  });

  it("saves a GitHub source of an organization, and reads one saved before as its repositories", async () => {
    const admin = await createUser({ isSuperadmin: true });
    const body = {
      kind: "github",
      name: "Code",
      schedule,
      retention: DEFAULT_RETENTION,
      config: { organization: "https://github.com/acme", repositories: ["acme/site"] },
      secrets: { token: "github-token-1234" },
    };
    const created = await request("POST", "/api/v1/sources", { userId: admin.id, body });
    expect(created.status).toBe(201);
    expect(created.body.source.config).toEqual({
      organization: "acme",
      repositories: [],
      tokenHint: "…1234",
    });
    const stored = await getDb().select().from(sources).where(eq(sources.id, created.body.source.id));
    expect(stored[0]!.config).toEqual({ organization: "acme", repositories: [] });

    const none = await request("PUT", `/api/v1/sources/${created.body.source.id}`, {
      userId: admin.id,
      body: { ...body, config: { organization: null, repositories: [] } },
    });
    expect(none.status).toBe(422);
    expect(none.body.error.fields).toHaveProperty(["config.repositories"]);

    // A row the previous version saved names its repositories only.
    await getDb()
      .update(sources)
      .set({ config: { repositories: ["acme/site"] } })
      .where(eq(sources.id, created.body.source.id));
    const read = await request("GET", `/api/v1/sources/${created.body.source.id}`, { userId: admin.id });
    expect(read.body.config).toEqual({ organization: null, repositories: ["acme/site"], tokenHint: "…1234" });
  });

  it("replaces an agent token: the old one stops working", async () => {
    const admin = await createUser({ isSuperadmin: true });
    const created = await request("POST", "/api/v1/sources", {
      userId: admin.id,
      body: { kind: "app", name: "Helpdesk", schedule, retention: DEFAULT_RETENTION },
    });
    const old = created.body.token as string;
    expect(old).toMatch(/^mgb_[A-Za-z0-9_-]{43}$/);
    expect(created.body.source.agent).toMatchObject({ lastSeenAt: null, tokenHint: `…${old.slice(-4)}` });
    const poll = {
      agent: { version: "0.1.0" },
      app: { name: "helpdesk", image: "" },
      database: true,
      volumes: [],
    };
    expect((await request("POST", "/api/agent/v1/poll", { token: old, body: poll })).status).toBe(200);
    const rotated = await request("POST", `/api/v1/sources/${created.body.source.id}/token`, {
      userId: admin.id,
      body: {},
    });
    expect((await request("POST", "/api/agent/v1/poll", { token: old, body: poll })).status).toBe(401);
    expect(
      (await request("POST", "/api/agent/v1/poll", { token: rotated.body.token, body: poll })).status,
    ).toBe(200);
  });

  it("deletes a source and, when asked, forgets its snapshots", async () => {
    const admin = await createUser({ isSuperadmin: true });
    await setUpTarget(admin);
    const keep = await request("POST", "/api/v1/sources", {
      userId: admin.id,
      body: { kind: "app", name: "Keep", schedule, retention: DEFAULT_RETENTION },
    });
    const forget = await request("POST", "/api/v1/sources", {
      userId: admin.id,
      body: { kind: "app", name: "Forget", schedule, retention: DEFAULT_RETENTION },
    });
    const repository = await openRepository(getDb());
    const directory = await mkdtemp(path.join(os.tmpdir(), "backup-source-"));
    await writeFile(path.join(directory, "a.txt"), "hello");
    for (const id of [keep.body.source.id, forget.body.source.id]) {
      await backupOutlineDirectory(repository, {
        tag: sourceTag(id),
        directory,
        parent: null,
        onRead: () => undefined,
      });
    }
    // That snapshot holds no backup.tar (it is a folder): restic dump fails, and so does the download.
    const [snapshot] = await listSnapshots(repository, sourceTag(keep.body.source.id));
    const response = await testApp().request(
      `/api/v1/sources/${keep.body.source.id}/snapshots/${snapshot!.shortId}/download`,
      { headers: { "x-test-user": admin.id } },
    );
    expect(response.status).toBe(200);
    await expect(response.arrayBuffer()).rejects.toThrow();
    expect(
      (await request("DELETE", `/api/v1/sources/${keep.body.source.id}?snapshots=keep`, { userId: admin.id }))
        .status,
    ).toBe(204);
    expect(
      (
        await request("DELETE", `/api/v1/sources/${forget.body.source.id}?snapshots=forget`, {
          userId: admin.id,
        })
      ).status,
    ).toBe(204);
    expect(await listSnapshots(repository, sourceTag(keep.body.source.id))).toHaveLength(1);
    // The next upkeep forgets them.
    expect(await listSnapshots(repository, sourceTag(forget.body.source.id))).toHaveLength(1);
    expect(await forgetDeletedSources(getDb(), repository)).toEqual([]);
    expect(await listSnapshots(repository, sourceTag(forget.body.source.id))).toHaveLength(0);
    expect(await listSnapshots(repository, sourceTag(keep.body.source.id))).toHaveLength(1);
    expect((await request("GET", "/api/v1/sources", { userId: admin.id })).body.items).toEqual([]);
  });
});
