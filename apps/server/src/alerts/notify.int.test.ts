import { createServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_RETENTION } from "@backups/shared/api/schedule";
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
  from: "backups@example.org",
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
    expect(posted[0]!.text).toMatch(/^\*\[Backups\] Test message\*\n.+ sent this test/);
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
      "*[Backups] Backup failed: Tickets &lt;prod&gt;*\nThe backup of Tickets &lt;prod&gt; failed.\n\n" +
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
    expect((await mails()).map((mail) => mail.Subject)).toContain(
      "[Backups] Backup back to normal: Helpdesk",
    );
  });

  it("shows the mail server's answer to a failed test, without the login", async () => {
    const admin = await createUser({ isSuperadmin: true });
    const login = { username: "backups@example.org", password: "wrong-smtp-pass" };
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
      expect((await mails()).map((mail) => mail.Subject)).toContain("[Backups] Backup is overdue: Tickets");
      const [alerted] = await getDb().select().from(sources).where(eq(sources.id, sourceId));
      expect(alerted!.alertState).toBe("overdue");
      expect(hits).toEqual([]);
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
