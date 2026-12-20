import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { PreparationEvent, PreparationReceipt } from "@backup/shared/api/monitoring";
import type { Actor } from "../auth/principal";
import { config } from "../config";
import { audit } from "../core/audit";
import { randomSecret, sha256Hex } from "../core/crypto";
import type { DbOrTx } from "../db/client";
import { sources } from "../db/schema";
import { conflict, unauthorized, validationError } from "../http/errors";

type State = NonNullable<typeof sources.$inferSelect.preparation>;

/** Resolve each local day separately. Move a skipped time forward by the gap
 * and use the first occurrence of a repeated time, once per day. */
export function nextDeadline(time: string, after: Date, zone: string): Date {
  const local = Temporal.Instant.fromEpochMilliseconds(after.getTime()).toZonedDateTimeISO(zone);
  const day = local.toPlainDate();
  const at = (date: Temporal.PlainDate) =>
    date.toZonedDateTime({ timeZone: zone, plainTime: time }).epochMilliseconds;
  const today = at(day);
  return new Date(today > after.getTime() ? today : at(day.add({ days: 1 })));
}

export function waiting(time: string, now = new Date()): State {
  return {
    deadline: nextDeadline(time, now, config().TZ).toISOString(),
    status: "waiting",
    at: null,
    runId: null,
    problem: null,
    pending: null,
  };
}

/** Advance even if the worker was down. A prior day's success covers only its own deadline. */
export function advance(state: State, time: string, now: Date): State {
  const due = new Date(state.deadline);
  if (due > now) return state;
  const next = nextDeadline(time, now, config().TZ).toISOString();
  if (state.problem === "failed" && state.status === "failed") return { ...state, deadline: next };
  return {
    ...state,
    deadline: next,
    status: "overdue",
    problem: "overdue",
    runId: state.status === "running" ? state.runId : null,
    pending: "overdue",
  };
}

export async function checkDeadlines(db: DbOrTx, now: Date) {
  const due = await db
    .select()
    .from(sources)
    .where(and(eq(sources.enabled, true), sql`${sources.preparation}->>'deadline' <= ${now.toISOString()}`));
  for (const row of due) {
    if (!row.preparation || !row.monitoring?.preparationBy) continue;
    // A report may have completed while these checks ran.
    await db
      .update(sources)
      .set({ preparation: advance(row.preparation, row.monitoring.preparationBy, now) })
      .where(and(eq(sources.id, row.id), eq(sources.preparation, row.preparation)));
  }
}

export async function rotatePreparationToken(db: DbOrTx, id: string, actor: Actor) {
  const token = "mgp_" + randomSecret();
  const [row] = await db
    .update(sources)
    .set({ preparationTokenHash: sha256Hex(token) })
    .where(and(eq(sources.id, id), sql`${sources.monitoring}->>'preparationBy' is not null`))
    .returning({ name: sources.name });
  if (!row) throw validationError({ monitoring: "Set a preparation deadline first" });
  await audit(db, actor, {
    action: "source.preparation-token",
    entityType: "source",
    entityId: id,
    summary: `Issued a new preparation token for ${row.name}`,
  });
  return token;
}

/** One source per token. Serialize starts, completions and rotation. No agent or admin privileges. */
export async function reportPreparation(
  db: DbOrTx,
  token: string,
  event: PreparationEvent,
): Promise<PreparationReceipt> {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(sources)
      .where(eq(sources.preparationTokenHash, sha256Hex(token)))
      .for("update");
    if (!row?.enabled || !row.monitoring?.preparationBy || !row.preparation)
      throw unauthorized("Invalid preparation token or paused source");
    const now = new Date();
    const state = advance(row.preparation, row.monitoring.preparationBy, now);
    const at = now.toISOString();
    if (event.status === "started") {
      if (state.status === "running") throw conflict("Preparation is already running");
      state.runId = randomUUID();
      state.status = "running";
    } else {
      if (event.runId !== state.runId) throw conflict("This preparation is no longer current");
      if (state.status === event.status) return { runId: event.runId };
      if (state.status !== "running" && state.status !== "overdue")
        throw conflict("Preparation already finished");
      if (event.status === "succeeded") {
        // Only an on-time success covers today's deadline. A late retry cannot cover tomorrow.
        const time = row.monitoring.preparationBy;
        const zone = config().TZ;
        const due = nextDeadline(time, now, zone);
        const date = new Intl.DateTimeFormat("en-CA", { timeZone: zone });
        if (date.format(due) === date.format(now))
          state.deadline = nextDeadline(time, due, zone).toISOString();
      }
      state.status = event.status;
      state.problem = event.status === "failed" ? "failed" : null;
      // Preserve a fast failure through a successful retry before the next alert check.
      if (state.problem) state.pending = state.problem;
    }
    state.at = at;
    await tx.update(sources).set({ preparation: state }).where(eq(sources.id, row.id));
    return { runId: state.runId! };
  });
}
