import { LOCK_EXHAUSTED, LOCK_PENDING } from "../runs/agent-policy";
import { checkAvailability } from "./availability";
import { createServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_RETENTION } from "@backup/shared/api/schedule";
import { resetConfigForTests } from "../config";
import { getDb } from "../db/client";
import { runs, sources } from "../db/schema";
import { createUser, request, resetDatabase, setUpTarget } from "../test/helpers";
import { readSetting, writeSetting } from "../core/settings";
import { checkAlerts, NOTIFICATIONS_KEY, sealHeartbeatUrl } from "./notify";

vi.mock("../auth/resolve", () => import("../test/resolve-mock"));

/** Mailpit of compose.dev.yaml (CI starts the same). */
const MAILPIT = process.env.TEST_MAILPIT_URL ?? "http://localhost:8125";
const SMTP_PORT = Number(process.env.TEST_SMTP_PORT ?? 1035);

async function mails(): Promise<{ Subject: string; To: { Address: string }[] }[]> {
  const response = await fetch(`${MAILPIT}/api/v1/messages`);
  return ((await response.json()) as { messages: { Subject: string; To: { Address: string }[] }[] }).messages;
}

const SLACK_TOKEN = "xoxb-test-token";

/**
 * Slack's API, answered here with `answer`; every other request goes out.
 * Returns what was posted to Slack.
 */
function fakeSlack(answer: () => { ok: boolean; error?: string }) {
  const posted: { channel: string; text: string; authorization: string | null }[] = [];
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith("https://slack.com/")) return real(input, init);
    const body = JSON.parse(String(init?.body)) as { channel: string; text: string };
    posted.push({ ...body, authorization: new Headers(init?.headers).get("authorization") });
    return Response.json(answer());
  });
  return posted;
}

const email = {
  enabled: true,
  host: "localhost",
  port: SMTP_PORT,
  security: "none",
  username: "",
  password: "",
  from: "backup@example.org",
  recipients: ["it@example.org"],
};

describe("alerts", () => {
  beforeEach(async () => {
    await resetDatabase();
    await fetch(`${MAILPIT}/api/v1/messages`, { method: "DELETE" });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.SLACK_BOT_TOKEN;
    resetConfigForTests();
  });

  it("groups a repository blockage across apps, reminds for critical sources, and resumes heartbeat only after recovery", async () => {
    process.env.SLACK_BOT_TOKEN = SLACK_TOKEN;
    resetConfigForTests();
    let slackOk = false;
    const posted = fakeSlack(() => ({ ok: slackOk }));
    const admin = await createUser({ isSuperadmin: true });
    const db = getDb();
    await setUpTarget(admin);
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(req.url!);
      res.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const heartbeatUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ping`;
      await request("PUT", "/api/v1/notifications", {
        userId: admin.id,
        body: {
          email,
          slackId: "C0123456789",
          heartbeatUrl,
          notifyRecovery: true,
        },
      });
      async function source(name: string, critical = false) {
        const [row] = await db
          .insert(sources)
          .values({
            kind: "app",
            name,
            schedule: { type: "daily", time: "02:00" },
            retention: DEFAULT_RETENTION,
            monitoring: { severity: critical ? "critical" : "normal", healthUrl: null, preparationBy: null },
          })
          .returning();
        return row!.id;
      }
      const first = await source("Fixture One", true);
      const second = await source("Fixture Two");
      const other = await source("Separate");
      const start = Date.now();
      const tick = (minute: number) => checkAlerts(db, new Date(start + minute * 60_000));
      const backup = (sourceId: string, error: string | null, minute: number) =>
        db.insert(runs).values({
          kind: "backup",
          sourceId,
          trigger: "schedule",
          status: error ? "failed" : "succeeded",
          error,
          queuedAt: new Date(start + minute * 60_000),
          finishedAt: new Date(start + minute * 60_000),
        });
      await db.insert(runs).values({
        kind: "backup",
        sourceId: first,
        trigger: "schedule",
        status: "queued",
        error: LOCK_PENDING,
      });
      await tick(0);
      expect(posted).toHaveLength(1);
      expect(posted[0]!.text).toContain("[Critical] Backup repository locked");
      expect(posted[0]!.text).not.toContain("Fixture");
      expect(await mails()).toHaveLength(1);
      expect(hits).toEqual([]);
      slackOk = true;
      await db.update(runs).set({ status: "failed", error: LOCK_EXHAUSTED, finishedAt: new Date() });
      await backup(second, LOCK_EXHAUSTED, 1);
      await tick(1);
      await tick(14);
      expect(posted).toHaveLength(2);
      expect(await mails()).toHaveLength(1);
      await tick(16);
      expect(posted).toHaveLength(3);
      expect(await mails()).toHaveLength(2);
      await backup(other, "The agent reported: dump failed", 17);
      await backup(first, null, 17);
      await tick(17);
      expect(posted.at(-1)!.text).toContain("Backup failed: Separate");
      expect(posted).toHaveLength(4);
      await backup(second, null, 18);
      await tick(18);
      await tick(19);
      expect(posted).toHaveLength(5);
      expect(posted.at(-1)!.text).toContain("Repository lock alert cleared");
      expect(hits).toEqual([]);
      await db.update(sources).set({ lastSuccessAt: new Date(start + 20 * 60_000) });
      await backup(other, null, 20);
      await tick(20);
      expect(posted.at(-1)!.text).toContain("Backup back to normal: Separate");
      expect(hits).toEqual(["/ping"]);
    } finally {
      server.close();
    }
  });

  it("detects an outage before collection, retries Slack alone and repeats critical alerts until recovery", async () => {
    process.env.SLACK_BOT_TOKEN = SLACK_TOKEN;
    resetConfigForTests();
    let ok = false;
    const posted = fakeSlack(() => ({ ok }));
    const { id: userId } = await createUser({ isSuperadmin: true });
    await request("PUT", "/api/v1/notifications", {
      userId,
      body: { email, slackId: "C0123456789", notifyRecovery: true },
    });
    const input = {
      kind: "app",
      name: "Sign-in",
      schedule: { type: "daily", time: "03:35" },
      retention: DEFAULT_RETENTION,
      monitoring: {
        healthUrl: "https://login.example.org/.well-known/openid-configuration",
        preparationBy: null,
        severity: "critical",
      },
    };
    const saved = await request("POST", "/api/v1/sources", { userId, body: input });
    const id = saved.body.source.id as string;
    const db = getDb();
    const start = Date.now();
    const check = vi.fn(async (): Promise<string | null> => "Unreachable or timed out");
    const tick = async (minute: number) => {
      const now = new Date(start + minute * 60000);
      await checkAvailability(db, now, check);
      await checkAlerts(db, now);
    };
    await tick(0);
    await tick(1);
    check.mockResolvedValueOnce(null);
    await tick(2);
    await tick(3);
    await tick(4);
    expect(posted).toHaveLength(0);
    await tick(5);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.text).toContain("[Critical] Service unavailable: Sign-in");
    expect(await mails()).toHaveLength(1);
    const dashboard = await request("GET", "/api/v1/dashboard", { userId });
    expect(dashboard.body.sources[0]).toMatchObject({
      status: "never",
      availability: { failures: 3 },
      deliveries: { availability: { email: { status: "sent" }, slack: { status: "failed" } } },
    });
    ok = true;
    await tick(6);
    await tick(19);
    expect(posted).toHaveLength(2);
    expect(await mails()).toHaveLength(1);
    await tick(20);
    expect(await mails()).toHaveLength(2);
    await tick(21);
    expect(posted).toHaveLength(3);
    check.mockResolvedValue(null);
    await tick(22);
    await tick(40);
    expect(posted).toHaveLength(4);
    expect(posted[3]!.text).toContain("Service back online");
    expect(await mails()).toHaveLength(3);
    expect(await db.select().from(runs)).toHaveLength(0);
    const edit = await request("PUT", `/api/v1/sources/${id}`, {
      userId,
      body: { ...input, monitoring: null },
    });
    expect(edit.status).toBe(200);
    expect(edit.body.availability).toBeUndefined();
    expect(edit.body.deliveries).toEqual({});
    check.mockClear();
    await tick(41);
    expect(check).not.toHaveBeenCalled();
  });

  it("reports an outage that recovered while alert delivery was busy", async () => {
    process.env.SLACK_BOT_TOKEN = SLACK_TOKEN;
    resetConfigForTests();
    const posted = fakeSlack(() => ({ ok: true }));
    const { id: userId } = await createUser({ isSuperadmin: true });
    await request("PUT", "/api/v1/notifications", {
      userId,
      body: { email: { ...email, enabled: false }, slackId: "C0123456789", notifyRecovery: true },
    });
    await request("POST", "/api/v1/sources", {
      userId,
      body: {
        kind: "app",
        name: "Archive",
        schedule: { type: "daily", time: "03:35" },
        retention: DEFAULT_RETENTION,
        monitoring: {
          healthUrl: "https://login.example.org/health",
          preparationBy: null,
          severity: "normal",
        },
      },
    });
    const db = getDb();
    for (const result of ["HTTP 502", "HTTP 502", "HTTP 502", null]) {
      await checkAvailability(db, new Date(), async () => result);
    }
    await checkAlerts(db);
    await checkAlerts(db);
    await checkAlerts(db);
    expect(posted).toHaveLength(2);
    expect(posted[0]!.text).toContain("Service unavailable");
    expect(posted[1]!.text).toContain("Service back online");
  });

  it("posts alerts to the saved Slack ID, also when the email fails", async () => {
    process.env.SLACK_BOT_TOKEN = SLACK_TOKEN;
    resetConfigForTests();
    let slackAnswer: { ok: boolean; error?: string } = { ok: true };
    const posted = fakeSlack(() => slackAnswer);
    const admin = await createUser({ isSuperadmin: true });
    const off = { email: { ...email, enabled: false }, heartbeatUrl: "", notifyRecovery: true };
    const testSlack = async () =>
      (await request("POST", "/api/v1/notifications/test-slack", { userId: admin.id, body: {} })).body;
    const attention = async () =>
      (
        (await request("GET", "/api/v1/dashboard", { userId: admin.id })).body as {
          attention: { message: string }[];
        }
      ).attention.map((item) => item.message);

    const fresh = await request("GET", "/api/v1/notifications", { userId: admin.id });
    expect(fresh.body).toMatchObject({ slackId: "", slackAvailable: true });
    expect(await testSlack()).toEqual({ ok: false, message: "Save a Slack ID first" });
    const refused = await request("PUT", "/api/v1/notifications", {
      userId: admin.id,
      body: { ...off, slackId: "#backups" },
    });
    expect(refused.status).toBe(422);
    expect(JSON.stringify(refused.body)).toContain("Enter a Slack channel or member ID");
    const saved = await request("PUT", "/api/v1/notifications", {
      userId: admin.id,
      body: { ...off, slackId: " c0123456789 " },
    });
    expect(saved.body).toMatchObject({ slackId: "C0123456789", slackAvailable: true });
    expect((await attention()).join("\n")).not.toMatch(/Nobody hears|Slack alerts are off/);
    // Left out, the saved ID stays.
    const kept = await request("PUT", "/api/v1/notifications", { userId: admin.id, body: off });
    expect(kept.body).toMatchObject({ slackId: "C0123456789" });

    expect(await testSlack()).toEqual({ ok: true, message: "Sent. Check Slack." });
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ channel: "C0123456789", authorization: `Bearer ${SLACK_TOKEN}` });
    expect(posted[0]!.text).toMatch(/^\*\[Backup\] Test message\*\n.+ sent this test/);
    slackAnswer = { ok: false, error: "not_in_channel" };
    expect(await testSlack()).toEqual({ ok: false, message: "Invite the Slack app to the channel first" });

    const created = await request("POST", "/api/v1/sources", {
      userId: admin.id,
      body: {
        kind: "app",
        name: "Tickets <prod>",
        schedule: { type: "daily", time: "02:00" },
        retention: DEFAULT_RETENTION,
      },
    });
    const sourceId = created.body.source.id as string;
    await getDb().insert(runs).values({
      kind: "backup",
      sourceId,
      trigger: "schedule",
      status: "failed",
      finishedAt: new Date(),
      error: "The agent reported: pg_dump failed",
    });
    // Slack refuses and email is off: nothing counts as sent.
    await checkAlerts(getDb());
    const [unsent] = await getDb().select().from(sources).where(eq(sources.id, sourceId));
    expect(unsent!.alertState).toBeNull();

    // A queued retry must not replace the error on the source or in the alert.
    await getDb().insert(runs).values({ kind: "backup", sourceId, trigger: "manual", status: "queued" });
    const source = await request("GET", `/api/v1/sources/${sourceId}`, { userId: admin.id });
    expect(source.body).toMatchObject({
      lastRun: { status: "queued" },
      lastFinishedRun: { status: "failed", error: "The agent reported: pg_dump failed" },
    });

    // The mail server is down, Slack takes it: sent, once.
    slackAnswer = { ok: true };
    posted.length = 0;
    await request("PUT", "/api/v1/notifications", {
      userId: admin.id,
      body: { ...off, email: { ...email, port: 1 } },
    });
    await checkAlerts(getDb());
    await checkAlerts(getDb());
    expect(posted).toHaveLength(1);
    expect(posted[0]!.text).toBe(
      "*[Backup] Backup failed: Tickets &lt;prod&gt;*\nThe backup of Tickets &lt;prod&gt; failed.\n\n" +
        `The agent reported: pg_dump failed\n\nSource: http://localhost:3000/sources/${sourceId}`,
    );
    const [alerted] = await getDb().select().from(sources).where(eq(sources.id, sourceId));
    expect(alerted!.alertState).toBe("failed");
    expect(await mails()).toEqual([]);

    // Without a bot token on the server, nothing goes to Slack.
    delete process.env.SLACK_BOT_TOKEN;
    resetConfigForTests();
    const without = await request("GET", "/api/v1/notifications", { userId: admin.id });
    expect(without.body).toMatchObject({ slackId: "C0123456789", slackAvailable: false });
    expect(await attention()).toContain(
      "Slack alerts are off: this server has no Slack bot token (SLACK_BOT_TOKEN).",
    );
    expect(await testSlack()).toEqual({
      ok: false,
      message: "This server has no Slack bot token: set SLACK_BOT_TOKEN",
    });
    expect(posted).toHaveLength(1);
  });

  it("emails once when a backup fails, and when it works again", async () => {
    const admin = await createUser({ isSuperadmin: true });
    const saved = await request("PUT", "/api/v1/notifications", {
      userId: admin.id,
      body: { email: { ...email, password: "smtp-pass" }, heartbeatUrl: "", notifyRecovery: true },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.email).toMatchObject({ passwordHint: "…pass", recipients: ["it@example.org"] });
    expect(JSON.stringify(saved.body)).not.toContain("smtp-pass");
    // Without credentials on this server: a username-less setup.
    await request("PUT", "/api/v1/notifications", {
      userId: admin.id,
      body: { email, heartbeatUrl: "", notifyRecovery: true },
    });
    const test = await request("POST", "/api/v1/notifications/test-email", { userId: admin.id, body: {} });
    expect(test.body).toEqual({ ok: true, message: "Sent. Check the recipients' inboxes." });

    const created = await request("POST", "/api/v1/sources", {
      userId: admin.id,
      body: {
        kind: "app",
        name: "Helpdesk",
        schedule: { type: "daily", time: "02:00" },
        retention: DEFAULT_RETENTION,
      },
    });
    const sourceId = created.body.source.id as string;
    await getDb().insert(runs).values({
      kind: "backup",
      sourceId,
      trigger: "schedule",
      status: "failed",
      finishedAt: new Date(),
      error: "The agent reported: pg_dump failed",
    });
    // The mail server is down: nothing counts as sent, so the next check tries again.
    await request("PUT", "/api/v1/notifications", {
      userId: admin.id,
      body: { email: { ...email, port: 1 }, heartbeatUrl: "", notifyRecovery: true },
    });
    await checkAlerts(getDb());
    const [unsent] = await getDb().select().from(sources).where(eq(sources.id, sourceId));
    expect(unsent!.alertState).toBeNull();
    await request("PUT", "/api/v1/notifications", {
      userId: admin.id,
      body: { email, heartbeatUrl: "", notifyRecovery: true },
    });
    await checkAlerts(getDb());
    await checkAlerts(getDb());
    const failed = (await mails()).filter((mail) => mail.Subject.includes("Backup failed: Helpdesk"));
    expect(failed).toHaveLength(1);
    expect(failed[0]!.To[0]!.Address).toBe("it@example.org");
    const [alerted] = await getDb().select().from(sources).where(eq(sources.id, sourceId));
    expect(alerted!.alertState).toBe("failed");

    await getDb()
      .insert(runs)
      .values({
        kind: "backup",
        sourceId,
        trigger: "manual",
        status: "succeeded",
        finishedAt: new Date(),
        snapshotId: "a".repeat(64),
      });
    await getDb().update(sources).set({ lastSuccessAt: new Date() }).where(eq(sources.id, sourceId));
    await checkAlerts(getDb());
    expect((await mails()).map((mail) => mail.Subject)).toContain("[Backup] Backup back to normal: Helpdesk");
  });

  it("alerts once when every backup of a week had the same warning, and again for another kind", async () => {
    process.env.SLACK_BOT_TOKEN = SLACK_TOKEN;
    resetConfigForTests();
    const posted = fakeSlack(() => ({ ok: true }));
    const admin = await createUser({ isSuperadmin: true });
    await request("PUT", "/api/v1/notifications", {
      userId: admin.id,
      body: { email: { ...email, enabled: false }, slackId: "C0123456789", notifyRecovery: true },
    });
    const db = getDb();
    const start = Date.now();
    const at = (night: number) => new Date(start + night * 24 * 3_600_000);
    const [source] = await db
      .insert(sources)
      .values({
        kind: "gmail",
        name: "Mail",
        schedule: { type: "daily", time: "02:00" },
        retention: DEFAULT_RETENTION,
        monitoring: { severity: "critical", healthUrl: null, preparationBy: null },
      })
      .returning();
    /** One night's backup and the alert checks after it: the subjects posted. */
    async function night(number: number, warnings: string[], error: string | null = null) {
      const before = posted.length;
      await db.insert(runs).values({
        kind: "backup",
        sourceId: source!.id,
        trigger: "schedule",
        status: error ? "failed" : warnings.length ? "warning" : "succeeded",
        warnings,
        error,
        queuedAt: at(number),
        finishedAt: at(number),
      });
      if (!error)
        await db
          .update(sources)
          .set({ lastSuccessAt: at(number) })
          .where(eq(sources.id, source!.id));
      await checkAlerts(db, at(number));
      await checkAlerts(db, new Date(at(number).getTime() + 3_600_000));
      return posted.slice(before).map((message) => message.text);
    }
    const names = "3 item(s) skipped: names the copy cannot hold";
    for (let number = 0; number < 6; number += 1) {
      // One refused mailbox, then two: the same kind of warning.
      const mailboxes = number % 2 ? "2 mailboxes could" : "1 mailbox could";
      expect(await night(number, [`${mailboxes} not be listed`])).toEqual([]);
    }
    const first = await night(6, ["1 mailbox could not be listed", names]);
    expect(first).toHaveLength(1);
    expect(first[0]).toContain("Backup incomplete for a week: Mail");
    expect(first[0]).toContain("- 1 mailbox could not be listed");
    expect(first[0]).not.toContain(names);

    // Another kind alerts after its own week. A failed night has its own alert.
    for (let number = 7; number < 12; number += 1) {
      if (number === 9) continue;
      expect(await night(number, ["1 mailbox could not be listed", names])).toEqual([]);
    }
    const second = await night(12, ["1 mailbox could not be listed", names]);
    expect(second).toHaveLength(1);
    expect(second[0]).toContain(names);

    const failed = await night(13, [], "The mail server is down");
    expect(failed.join()).toContain("Backup failed: Mail");
    expect(failed.join()).not.toContain("warnings");
    expect((await night(14, ["1 mailbox could not be listed", names])).join()).not.toContain("incomplete");

    // A kind that went away alerts again once it was back for a week.
    expect(await night(15, ["1 mailbox could not be listed"])).toEqual([]);
    for (let number = 16; number < 22; number += 1) {
      expect(await night(number, ["1 mailbox could not be listed", names])).toEqual([]);
    }
    expect((await night(22, ["1 mailbox could not be listed", names])).join()).toContain(names);

    const clean = await night(23, []);
    expect(clean).toHaveLength(1);
    expect(clean[0]).toContain("Lasting warnings gone: Mail");
    expect(await night(24, [names])).toEqual([]);
  });

  it("shows the mail server's answer to a failed test, without the login", async () => {
    const admin = await createUser({ isSuperadmin: true });
    const login = { username: "backup@example.org", password: "wrong-smtp-pass" };
    const server = createTcpServer((socket) => {
      socket.on("error", () => undefined);
      socket.write("220 mail.example.org ESMTP\r\n");
      socket.on("data", (data) =>
        socket.write(
          String(data).startsWith("EHLO")
            ? "250-mail.example.org\r\n250 AUTH PLAIN\r\n"
            : `535 5.7.8 ${login.username}: ${login.password} is not the password\r\n`,
        ),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await request("PUT", "/api/v1/notifications", {
        userId: admin.id,
        body: {
          email: { ...email, host: "127.0.0.1", port, ...login },
          heartbeatUrl: "",
          notifyRecovery: true,
        },
      });
      const test = await request("POST", "/api/v1/notifications/test-email", { userId: admin.id, body: {} });
      expect(test.body).toEqual({
        ok: false,
        message: "The mail server refused: 535 5.7.8 ***: *** is not the password",
      });
    } finally {
      server.close();
    }
  });

  it("alerts on an overdue source while a backup of it waits in the queue", async () => {
    const admin = await createUser({ isSuperadmin: true });
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(req.url ?? "");
      res.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ping/abc`;
    try {
      await request("PUT", "/api/v1/notifications", {
        userId: admin.id,
        body: { email, heartbeatUrl: url, notifyRecovery: true },
      });
      await setUpTarget(admin);
      const created = await request("POST", "/api/v1/sources", {
        userId: admin.id,
        body: {
          kind: "app",
          name: "Tickets",
          schedule: { type: "daily", time: "02:00" },
          retention: DEFAULT_RETENTION,
        },
      });
      const sourceId = created.body.source.id as string;
      // Never backed up since it was added ten days ago, and its run waits behind a long one.
      await getDb()
        .update(sources)
        .set({ createdAt: new Date(Date.now() - 10 * 86_400_000) })
        .where(eq(sources.id, sourceId));
      await getDb().insert(runs).values({ kind: "backup", sourceId, trigger: "schedule", status: "queued" });
      await checkAlerts(getDb());
      expect((await mails()).map((mail) => mail.Subject)).toContain("[Backup] Backup is overdue: Tickets");
      const [alerted] = await getDb().select().from(sources).where(eq(sources.id, sourceId));
      expect(alerted!.alertState).toBe("overdue");
      expect(hits).toEqual([]);
    } finally {
      server.close();
    }
  });

  it("suspends the heartbeat on missed samples, independently of service recovery", async () => {
    const admin = await createUser({ isSuperadmin: true });
    const db = getDb();
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(req.url ?? "");
      res.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const heartbeatUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ping`;
      await request("PUT", "/api/v1/notifications", {
        userId: admin.id,
        body: { email, heartbeatUrl, notifyRecovery: true },
      });
      await setUpTarget(admin);
      const input = {
        kind: "app",
        name: "Login",
        schedule: { type: "daily", time: "03:35" },
        retention: DEFAULT_RETENTION,
        monitoring: {
          healthUrl: "https://login.example.org/health",
          preparationBy: null,
          severity: "normal",
        },
      };
      const created = await request("POST", "/api/v1/sources", { userId: admin.id, body: input });
      const id = created.body.source.id as string;
      const [row] = await db.select().from(sources).where(eq(sources.id, id));
      const tick = (ms: number) => new Date(row!.updatedAt.getTime() + ms);
      await checkAlerts(db, tick(179999));
      expect(await mails()).toHaveLength(0);
      await checkAlerts(db, tick(180000));
      expect((await mails())[0]?.Subject).toContain("Monitoring overdue");
      await checkAvailability(db, tick(240000), async () => null);
      await checkAlerts(db, tick(240000));
      expect((await mails())[0]?.Subject).toContain("Monitoring resumed");
      await checkAlerts(db, tick(1200000));
      await checkAlerts(db, tick(1260000));
      expect(hits).toHaveLength(1);
      expect(await mails()).toHaveLength(3);
      await checkAvailability(db, tick(1320000), async () => "HTTP 503");
      await checkAlerts(db, tick(1320000));
      expect(hits).toHaveLength(2);
      const subjects = (await mails()).map((m) => m.Subject);
      expect(subjects[0]).toContain("Monitoring resumed");
      expect(subjects.join(" ")).not.toContain("Service back online");
    } finally {
      server.close();
    }
  });

  it("calls the heartbeat only while all is well", async () => {
    const admin = await createUser({ isSuperadmin: true });
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(req.url ?? "");
      res.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ping/abc`;
    try {
      await request("PUT", "/api/v1/notifications", {
        userId: admin.id,
        body: { email: { ...email, enabled: false }, heartbeatUrl: url, notifyRecovery: true },
      });
      // No repository yet: not well.
      await checkAlerts(getDb());
      expect(hits).toEqual([]);
      await setUpTarget(admin);
      await checkAlerts(getDb());
      expect(hits).toEqual(["/ping/abc"]);
      // Not again within 15 minutes.
      await checkAlerts(getDb());
      expect(hits).toHaveLength(1);
      const view = await request("GET", "/api/v1/notifications", { userId: admin.id });
      expect(view.body.heartbeat).toMatchObject({ ok: true, message: null });
      expect(view.body.heartbeatUrlHint).toBe(`${new URL(url).origin}/…`);
      expect(JSON.stringify(view.body)).not.toContain("ping/abc");
    } finally {
      server.close();
    }
  });

  it("encrypts the heartbeat URL of 0.1.4 once, keeps it when it is left out, and drops it on null", async () => {
    const admin = await createUser({ isSuperadmin: true });
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(req.url ?? "");
      res.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ping/plain`;
    const save = (heartbeatUrl?: string | null) =>
      request("PUT", "/api/v1/notifications", {
        userId: admin.id,
        body: { email: { ...email, enabled: false }, heartbeatUrl, notifyRecovery: true },
      });
    const test = async () =>
      (await request("POST", "/api/v1/notifications/test-heartbeat", { userId: admin.id, body: {} })).body;
    const stored = async () => JSON.stringify(await readSetting(getDb(), NOTIFICATIONS_KEY));
    try {
      await save("");
      const plain = await readSetting<Record<string, unknown>>(getDb(), NOTIFICATIONS_KEY);
      await writeSetting(getDb(), NOTIFICATIONS_KEY, { ...plain, heartbeatUrl: url });
      // Before the worker encrypted it, it works and is not shown.
      expect(await test()).toMatchObject({ ok: true });
      const view = await request("GET", "/api/v1/notifications", { userId: admin.id });
      expect(JSON.stringify(view.body)).not.toContain("ping/plain");
      // Two workers that start, and a save that keeps the URL, at the same time.
      await Promise.all([sealHeartbeatUrl(getDb()), save(), sealHeartbeatUrl(getDb())]);
      const sealed = await stored();
      expect(sealed).toMatch(/"heartbeatUrl":"v1:/);
      expect(sealed).not.toContain("ping/plain");
      await sealHeartbeatUrl(getDb());
      expect(await stored()).toBe(sealed);
      expect((await save()).body).toMatchObject({ heartbeatUrlHint: `${new URL(url).origin}/…` });
      expect(await test()).toMatchObject({ ok: true });
      expect(hits).toEqual(["/ping/plain", "/ping/plain"]);

      // Encrypted with another ENCRYPTION_KEY: said, not called.
      const value = await readSetting<Record<string, unknown>>(getDb(), NOTIFICATIONS_KEY);
      await writeSetting(getDb(), NOTIFICATIONS_KEY, { ...value, heartbeatUrl: "v1:AAAA:AAAA:AAAA" });
      expect(await test()).toMatchObject({ ok: false, message: expect.stringContaining("enter it again") });
      const unreadable = await request("GET", "/api/v1/notifications", { userId: admin.id });
      expect(unreadable.body.heartbeatUrlHint).toBe("…");

      expect((await save(null)).body).toMatchObject({ heartbeatUrlHint: null });
      expect(await test()).toEqual({ ok: false, message: "Set a heartbeat URL first" });
      expect(hits).toHaveLength(2);
    } finally {
      server.close();
    }
  });
});
