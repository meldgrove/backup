import type { Check, SourceAlert } from "@backup/shared/api/monitoring";
import * as Sentry from "@sentry/node";
import nodemailer from "nodemailer";
import { and, eq, sql } from "drizzle-orm";
import {
  DEFAULT_NOTIFICATIONS,
  type Notifications,
  type NotificationsInput,
  type TestResult,
} from "@backup/shared/api/notifications";
import type { notificationsInputSchema } from "@backup/shared/api/notifications";
import type { z } from "zod";
import { config } from "../config";
import type { Db, DbOrTx } from "../db/client";
import { sources } from "../db/schema";
import { logger } from "../logger";
import { decryptSecret, encryptSecret, secretHint } from "../core/crypto";
import { readSetting, readSettingForUpdate, updateSetting, writeSetting } from "../core/settings";
import { audit } from "../core/audit";
import { isOperator, type Actor } from "../auth/principal";
import { lockProblem } from "../runs/agent-policy";
import { lastingWarnings, latestRun, warningKind } from "../runs/service";
import { sourceProblem } from "../sources/schedule";
import { listSourceRows, sourceViews, type SourceRow } from "../sources/service";
import { readTarget } from "../target/target";
import { postSlackMessage, slackEscape } from "./slack";
import { smtpReply } from "./smtp-reply";

/** Each enabled source has independent availability, preparation and backup alerts. */
export const NOTIFICATIONS_KEY = "notifications";
const HEARTBEAT_STATE_KEY = "heartbeat";
const SYSTEM_ALERT_KEY = "system_alert";
const HEARTBEAT_EVERY_MS = 15 * 60_000;

type StoredNotifications = {
  email: Omit<Notifications["email"], "passwordHint"> & { password: string | null };
  /** Encrypted, or as 0.1.4 stored it until `sealHeartbeatUrl` ran; "" without one. */
  heartbeatUrl: string;
  /** The Slack channel or member ID; missing in what versions before Slack alerts stored. */
  slackId?: string;
  notifyRecovery: boolean;
};
type HeartbeatState = { at: string; ok: boolean; message: string | null };

function unsaved(): StoredNotifications {
  const { email, notifyRecovery } = DEFAULT_NOTIFICATIONS;
  const { passwordHint: _hint, ...emailRest } = email;
  return { email: { ...emailRest, password: null }, heartbeatUrl: "", slackId: "", notifyRecovery };
}

async function stored(db: DbOrTx): Promise<StoredNotifications> {
  return (await readSetting<StoredNotifications>(db, NOTIFICATIONS_KEY)) ?? unsaved();
}

/** The heartbeat URL of a stored one, or null when it was encrypted with another ENCRYPTION_KEY. */
function readHeartbeatUrl(saved: string): string | null {
  // As 0.1.4 stored it.
  if (/^https?:/i.test(saved)) return saved;
  try {
    return decryptSecret(saved);
  } catch {
    return null;
  }
}

/** Encrypts the heartbeat URL that 0.1.4 and earlier stored; the worker does it when it starts. */
export async function sealHeartbeatUrl(db: Db): Promise<void> {
  await db.transaction(async (tx) => {
    const value = await readSettingForUpdate<StoredNotifications>(tx, NOTIFICATIONS_KEY);
    if (!value || !/^https?:/i.test(value.heartbeatUrl)) return;
    const heartbeatUrl = encryptSecret(value.heartbeatUrl);
    await writeSetting<StoredNotifications>(tx, NOTIFICATIONS_KEY, { ...value, heartbeatUrl });
    logger.info("heartbeat URL encrypted");
  });
}

export async function notificationsView(db: DbOrTx): Promise<Notifications> {
  const { heartbeatUrl, slackId, notifyRecovery, ...value } = await stored(db);
  const { password, ...email } = value.email;
  const url = heartbeatUrl ? URL.parse(readHeartbeatUrl(heartbeatUrl) ?? "") : null;
  let hint: string | null = null;
  if (password) {
    try {
      hint = secretHint(decryptSecret(password));
    } catch {
      hint = "…";
    }
  }
  return {
    email: { ...email, passwordHint: hint },
    heartbeatUrlHint: heartbeatUrl ? (url ? `${url.origin}/…` : "…") : null,
    slackId: slackId ?? "",
    slackAvailable: Boolean(config().SLACK_BOT_TOKEN),
    notifyRecovery,
    heartbeat: await readSetting<HeartbeatState>(db, HEARTBEAT_STATE_KEY),
  };
}

export async function saveNotifications(
  db: DbOrTx,
  input: z.output<typeof notificationsInputSchema>,
  actor: Actor,
) {
  const { password, ...email } = input.email;
  // Locked: what a save keeps is what another save or the worker's start just wrote.
  await updateSetting<StoredNotifications>(db, NOTIFICATIONS_KEY, (value) => {
    const current = value ?? unsaved();
    return {
      heartbeatUrl:
        input.heartbeatUrl === undefined
          ? current.heartbeatUrl
          : input.heartbeatUrl
            ? encryptSecret(input.heartbeatUrl)
            : "",
      slackId: input.slackId ?? current.slackId ?? "",
      notifyRecovery: input.notifyRecovery,
      email: { ...email, password: password ? encryptSecret(password) : current.email.password },
    };
  });
  await audit(db, actor, {
    action: "notifications.update",
    entityType: "notifications",
    summary: "Changed the alerts",
  });
}

export type Mail = { subject: string; text: string };

/**
 * Sends a mail to every recipient; throws a readable error. False when email
 * is off (nothing was sent: an alert then waits until it is on).
 */
export async function sendMail(
  db: DbOrTx,
  mail: Mail,
  options: { evenWhenOff?: boolean } = {},
): Promise<boolean> {
  const settings = (await stored(db)).email;
  if (!settings.enabled && !options.evenWhenOff) return false;
  if (!settings.host || !settings.from || settings.recipients.length === 0) {
    throw new Error("Set the SMTP server, the sender and at least one recipient");
  }
  const login = {
    username: settings.username,
    password: settings.username && settings.password ? decryptSecret(settings.password) : "",
  };
  const transport = nodemailer.createTransport({
    host: settings.host,
    port: settings.port,
    secure: settings.security === "tls",
    requireTLS: settings.security === "starttls",
    ignoreTLS: settings.security === "none",
    auth: login.username ? { user: login.username, pass: login.password } : undefined,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
  try {
    await transport.sendMail({
      from: settings.from,
      to: settings.recipients,
      subject: `[${config().APP_NAME}] ${mail.subject}`,
      text: `${mail.text}\n\n${config().APP_URL}\n`,
    });
  } catch (error) {
    const code =
      (error as { code?: string; responseCode?: number }).responseCode ?? (error as { code?: string }).code;
    const reply = smtpReply(error, login);
    // With a reply, nothing is lost: the cause would only repeat it, as it came, in the log.
    throw new Error(
      `The mail server refused: ${reply ?? code ?? (error as Error).message}`.slice(0, 300),
      reply ? undefined : { cause: error },
    );
  } finally {
    transport.close();
  }
  return true;
}

/** Who pressed a test button, for the test message. */
function tester(actor: Actor): string {
  return isOperator(actor) ? `The operator command (${actor.command})` : actor.email;
}

/** The test button: a mail to the recipients with the saved settings, even while email is off. */
export async function sendTestEmail(db: DbOrTx, actor: Actor): Promise<TestResult> {
  try {
    await sendMail(
      db,
      {
        subject: "Test email",
        text: `${tester(actor)} sent this test from the notification settings. Alerts about failed and overdue backups arrive the same way.`,
      },
      { evenWhenOff: true },
    );
    return { ok: true, message: "Sent. Check the recipients' inboxes." };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "Not sent" };
  }
}

/** An alert as a Slack message: the subject in bold, then the text. */
function slackText(mail: Mail): string {
  return `*${slackEscape(`[${config().APP_NAME}] ${mail.subject}`)}*\n${slackEscape(mail.text)}`;
}

/**
 * Posts an alert to the saved Slack ID; throws a readable error. False when
 * Slack is off: the server has no bot token, or no Slack ID is saved.
 */
export async function sendSlack(db: DbOrTx, mail: Mail): Promise<boolean> {
  const token = config().SLACK_BOT_TOKEN;
  const { slackId } = await stored(db);
  if (!token || !slackId) return false;
  await postSlackMessage(token, slackId, slackText(mail));
  return true;
}

/** The Slack test button: a message to the saved Slack ID. */
export async function sendTestSlack(db: DbOrTx, actor: Actor): Promise<TestResult> {
  if (!config().SLACK_BOT_TOKEN) {
    return { ok: false, message: "This server has no Slack bot token: set SLACK_BOT_TOKEN" };
  }
  if (!(await stored(db)).slackId) return { ok: false, message: "Save a Slack ID first" };
  try {
    await sendSlack(db, {
      subject: "Test message",
      text: `${tester(actor)} sent this test from the notification settings. Alerts about failed and overdue backups arrive the same way.`,
    });
    return { ok: true, message: "Sent. Check Slack." };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : "Not sent" };
  }
}

/** Calls the heartbeat URL. */
export async function callHeartbeat(url: string): Promise<{ ok: boolean; message: string | null }> {
  try {
    // The URL's path is its secret: no trace span (Sentry) records it.
    const response = await Sentry.suppressTracing(() =>
      fetch(url, { method: "GET", signal: AbortSignal.timeout(15_000), redirect: "follow" }),
    );
    await response.body?.cancel();
    return response.ok ? { ok: true, message: null } : { ok: false, message: `HTTP ${response.status}` };
  } catch (error) {
    return {
      ok: false,
      message:
        (error as { name?: string }).name === "TimeoutError"
          ? "No answer within 15 seconds"
          : "Not reachable",
    };
  }
}

/** Calls the saved heartbeat URL and records the outcome. */
async function sendHeartbeat(db: DbOrTx, saved: string, now: Date) {
  const url = readHeartbeatUrl(saved);
  const result = url
    ? await callHeartbeat(url)
    : { ok: false, message: "The saved URL cannot be read with this ENCRYPTION_KEY: enter it again" };
  await writeSetting(db, HEARTBEAT_STATE_KEY, { at: now.toISOString(), ...result });
  return result;
}

const problemText = { failed: "failed", overdue: "is overdue" } as const;

/**
 * Compares each source's status with what the admins were last told and
 * sends what changed; calls the heartbeat while nothing is wrong.
 */
export async function checkAlerts(db: Db, now = new Date()) {
  const settings = await stored(db);
  const rows = await listSourceRows(db);
  const views = await sourceViews(db, rows, now);
  // All agents write to one repository. A pending retry still counts as
  // blocked, and an earlier failure remains visible until an actual save.
  const blocked = views.filter(
    (view) =>
      view.enabled &&
      (lockProblem(view.lastRun?.error ?? null) || lockProblem(view.lastFinishedRun?.error ?? null)),
  );
  let healthy = blocked.length === 0;
  const lockKey = "repository_lock_alert";
  const previous = await readSetting<SourceAlert>(db, lockKey);
  const critical = blocked.some((view) => view.monitoring?.severity === "critical");
  const lockAlert = await deliverAlert(db, settings, now, {
    previous,
    critical,
    problem: blocked.length ? "failed" : null,
    mail: blocked.length
      ? {
          subject: "Backup repository locked",
          text: `A repository lock blocked app backups. Check for an active restic operation. Review missed collections in Runs.\n\n${config().APP_URL}/runs`,
        }
      : {
          subject: "Repository lock alert cleared",
          text: "No enabled app currently reports a blocked backup. Check Runs for missed collections.",
        },
  });
  if (lockAlert) await writeSetting(db, lockKey, lockAlert);
  for (const view of views) {
    const row = rows.find((item) => item.id === view.id)!;
    // Use the same finished run for both the decision and the message, even during a retry.
    const problem = sourceProblem({
      enabled: row.enabled,
      schedule: row.schedule,
      createdAt: row.createdAt,
      lastSuccessAt: row.lastSuccessAt,
      lastFinished: view.lastFinishedRun,
      now,
    });
    if (!row.enabled) continue;
    const unavailable = Boolean(row.availability?.pending) || (row.availability?.failures ?? 0) >= 3;
    const preparation = row.preparation?.problem ?? row.preparation?.pending ?? null;
    if (problem || unavailable || preparation || view.monitoringOverdue) healthy = false;
    const alert = sourceNotifier(db, row, settings, now);
    await alert(
      "sampling",
      view.monitoringOverdue ? "overdue" : null,
      view.monitoringOverdue
        ? {
            subject: "Monitoring overdue",
            text: "No service check has completed in the past three minutes. Check the Backup worker.",
          }
        : { subject: "Monitoring resumed", text: "Backup is checking the service again." },
    );
    await alert(
      "availability",
      unavailable ? "unavailable" : null,
      unavailable
        ? {
            subject: "Service unavailable",
            text: `Three or more consecutive checks failed. ${row.availability?.message ?? ""}`,
          }
        : { subject: "Service back online", text: "The public endpoint responds again." },
    );
    if (row.availability?.pending) {
      await db
        .update(sources)
        .set({ availability: sql`${sources.availability} - 'pending'` })
        .where(
          and(eq(sources.id, row.id), sql`${sources.availability}->>'pending' = ${row.availability.pending}`),
        );
    }
    await alert(
      "preparation",
      preparation,
      preparation
        ? {
            subject: `Preparation ${problemText[preparation]}`,
            text:
              preparation === "failed"
                ? "The preparation script reported a failure."
                : "No successful preparation was reported by the daily deadline.",
          }
        : { subject: "Preparation back to normal", text: "The preparation script reported success." },
    );
    if (row.preparation?.pending) {
      // Only acknowledge the report we saw. The active problem persists until success.
      await db
        .update(sources)
        .set({ preparation: { ...row.preparation, pending: null } })
        .where(and(eq(sources.id, row.id), eq(sources.preparation, row.preparation)));
    }
    // A failed run has its own alert and says nothing about the warnings before it.
    if (view.lastFinishedRun && view.lastFinishedRun.status !== "failed") {
      const { warnings } = view.lastFinishedRun;
      const kinds = warnings.map(warningKind);
      const told = (row.deliveries?.warnings?.about ?? []).filter((kind) => kinds.includes(kind));
      const lasting = warnings.length ? await lastingWarnings(db, row.id) : [];
      const about = [...new Set([...told, ...lasting])];
      const shown = warnings.filter((warning) => about.includes(warningKind(warning)));
      await alert(
        "warnings",
        about.length ? "lasting" : null,
        about.length
          ? {
              subject: "Backup incomplete for a week",
              text: `Every backup of ${view.name} in the past week ended with these warnings. Newer versions of the affected items may be missing from the backup.\n\n${shown.map((warning) => `- ${warning}`).join("\n")}`,
            }
          : {
              subject: "Lasting warnings gone",
              text: `The last backup of ${view.name} no longer has the warnings reported earlier.`,
            },
        about,
      );
    }
    // The shared lock notice already reports this specific failure. Other
    // problems (including a failure predating a pending retry) stay independent.
    if (problem === "failed" && lockProblem(view.lastFinishedRun?.error ?? null)) continue;
    if (problem || ["ok", "warning"].includes(view.status)) {
      const detail =
        problem === "failed"
          ? (view.lastFinishedRun?.error ?? "See the run in the app.")
          : `The last successful backup: ${view.lastSuccessAt ?? "never"}.`;
      await alert(
        "backup",
        problem,
        problem
          ? {
              subject: `Backup ${problemText[problem]}`,
              text: `The backup of ${view.name} ${problemText[problem]}.\n\n${detail}`,
            }
          : { subject: "Backup back to normal", text: `The backup of ${view.name} works again.` },
      );
    }
  }

  // The upkeep and this app's own backup: one alert per failed run.
  const systemAlert = (await readSetting<Record<string, string | null>>(db, SYSTEM_ALERT_KEY)) ?? {};
  for (const [kind, name] of [
    ["maintenance", "The daily upkeep of the backup repository"],
    ["self", "The backup of this app's own database"],
  ] as const) {
    // The newest finished run: a retry that is queued or running does not count yet.
    const run = await latestRun(db, kind, { finished: true });
    if (run?.status !== "failed") continue;
    healthy = false;
    if (systemAlert[kind] === run.id) continue;
    const sent = await sendSafely(db, {
      subject: `${name} failed`,
      text: `${name} failed:\n\n${run.error ?? ""}\n\nRun: ${config().APP_URL}/runs/${run.id}`,
    });
    if (sent) {
      systemAlert[kind] = run.id;
      await writeSetting(db, SYSTEM_ALERT_KEY, systemAlert);
    }
  }

  const target = await readTarget(db);
  if (!target?.password || target.repository.state !== "ready") healthy = false;
  if (healthy && settings.heartbeatUrl) {
    const last = await readSetting<HeartbeatState>(db, HEARTBEAT_STATE_KEY);
    if (!last || now.getTime() - new Date(last.at).getTime() >= HEARTBEAT_EVERY_MS - 30_000) {
      const result = await sendHeartbeat(db, settings.heartbeatUrl, now);
      if (!result.ok) logger.warn({ code: result.message }, "heartbeat call failed");
    }
  }
}

/**
 * Sends an alert by email and to Slack. It counts as sent when one of them
 * delivered it; false when none did (it is tried again at the next check).
 */
async function sendSafely(db: Db, mail: Mail): Promise<boolean> {
  const [email, slack] = await Promise.all([
    sendMail(db, mail).catch((error: unknown) => {
      logger.warn({ err: error }, "alert email not sent");
      return false;
    }),
    sendSlack(db, mail).catch((error: unknown) => {
      logger.warn({ err: error }, "Slack alert not sent");
      return false;
    }),
  ]);
  return email || slack;
}

const REMINDER_MS = 15 * 60_000;

/** Each problem has its own recovery. Retry failed channels without repeating successful ones. */
async function deliverAlert(
  db: Db,
  settings: StoredNotifications,
  now: Date,
  options: {
    critical: boolean;
    problem: SourceAlert["problem"];
    previous?: SourceAlert | null;
    /** What a `lasting` problem is about: something new makes it a new problem. */
    about?: string[];
    legacy?: string | null;
    mail: Mail;
    sourceId?: string;
    check?: Check;
  },
): Promise<SourceAlert | undefined> {
  const { critical, problem, previous, about, legacy } = options;
  const mail = { ...options.mail, subject: `${critical ? "[Critical] " : ""}${options.mail.subject}` };
  const at = now.toISOString();
  const channels = {
    email: settings.email.enabled,
    slack: Boolean(settings.slackId && config().SLACK_BOT_TOKEN),
  };
  if (!problem && !previous && !legacy) return;
  if (legacy && legacy === problem && !critical) return;
  const ongoing = previous?.problem === problem;
  const same = ongoing && (about ?? []).every((item) => previous.about?.includes(item));
  async function deliver(channel: "email" | "slack"): Promise<SourceAlert["email"]> {
    const last = previous?.[channel];
    const off = { status: "off" as const, at, sent: false };
    if (!problem && same && last && last.status !== "failed") return last;
    if (!problem && (!settings.notifyRecovery || (!same && !last?.sent && !legacy))) return off;
    if (same && last?.status === "sent") {
      const reminder = critical && problem && now.getTime() - Date.parse(last.at) >= REMINDER_MS;
      if (!reminder) return last;
    }
    if (!channels[channel])
      return same && last?.status === "off" ? last : { ...off, sent: Boolean(ongoing && last?.sent) };
    try {
      const sent = await (channel === "email" ? sendMail : sendSlack)(db, mail);
      return sent ? { status: "sent", at, sent: true } : off;
    } catch {
      logger.warn({ sourceId: options.sourceId, channel, check: options.check }, "source alert not sent");
      return { status: "failed", at, sent: Boolean(ongoing && last?.sent) };
    }
  }
  const [email, slack] = await Promise.all([deliver("email"), deliver("slack")]);
  // A kind that is gone is dropped from the record: back for a week, it alerts again.
  const unchanged = (about?.length ?? 0) === (previous?.about?.length ?? 0);
  if (same && unchanged && email === previous.email && slack === previous.slack) return;
  return { problem, ...(about?.length ? { about } : {}), email, slack };
}

function sourceNotifier(db: Db, row: SourceRow, settings: StoredNotifications, now: Date) {
  return async (check: Check, problem: SourceAlert["problem"], message: Mail, about?: string[]) => {
    // Lasting warnings can stay for good: one alert, no reminders.
    const critical = check !== "warnings" && row.monitoring?.severity === "critical";
    const previous = row.deliveries?.[check];
    const legacy = check === "backup" && !previous ? row.alertState : null;
    const alert = await deliverAlert(db, settings, now, {
      critical,
      problem,
      previous,
      about,
      legacy,
      sourceId: row.id,
      check,
      mail: {
        subject: `${message.subject}: ${row.name}`,
        text: `${message.text}\n\nSource: ${config().APP_URL}/sources/${row.id}`,
      },
    });
    if (!alert) return;
    const sent = alert.email.sent || alert.slack.sent;
    await db
      .update(sources)
      .set({
        deliveries: sql`coalesce(${sources.deliveries}, '{}'::jsonb) || ${JSON.stringify({ [check]: alert })}::jsonb`,
        ...(check === "backup"
          ? { alertState: sent ? problem : null, ...(sent ? { alertedAt: now } : {}) }
          : {}),
      })
      .where(
        and(
          eq(sources.id, row.id),
          eq(sources.enabled, true),
          sql`${sources.monitoring} is not distinct from ${row.monitoring ? JSON.stringify(row.monitoring) : null}::jsonb`,
        ),
      );
  };
}

export async function testHeartbeat(db: DbOrTx): Promise<TestResult> {
  const settings = await stored(db);
  if (!settings.heartbeatUrl) return { ok: false, message: "Set a heartbeat URL first" };
  const result = await sendHeartbeat(db, settings.heartbeatUrl, new Date());
  return { ok: result.ok, message: result.ok ? "The heartbeat URL answered" : (result.message ?? "Failed") };
}

export type { NotificationsInput };
