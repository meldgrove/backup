import { createHash } from "node:crypto";
import { and, eq, gt, lt, sql } from "drizzle-orm";
import { decodeProtectedHeader } from "jose";
import { z } from "zod";
import { config } from "../config";
import { encryptSecret } from "../core/crypto";
import type { Db, Tx } from "../db/client";
import { nativeLogouts, sessions, staffRevisions, users, type StaffPolicy } from "../db/schema";

const text = z
  .string()
  .min(1)
  .refine((value) => !value.includes("\0"));
const login = z.object({
  sid: text.max(255),
  mg_rev: text,
  mg_protected: z.literal(true),
  auth_time: z.int().positive(),
  groups: z.array(text),
});
const status = z.discriminatedUnion("active", [
  z.object({ active: z.literal(false) }),
  z.object({
    active: z.literal(true),
    revision: text,
    sub: text,
    groups: z.array(text),
    protected: z.boolean().optional(),
  }),
]);

/** Compare the exact approved IAM groups and revision. Neither can grant administrator rights. */
function fingerprint(revision: string, groups: string[]) {
  return createHash("sha256")
    .update(JSON.stringify([revision, groups.toSorted()]))
    .digest("hex");
}

async function check(sub: string, rights: string, sid?: string) {
  try {
    const { OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET } = config();
    const response = await fetch(OIDC_ISSUER + "/native/status", {
      method: "POST",
      headers: { "content-type": "application/json" },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(4000),
      body: JSON.stringify({ client_id: OIDC_CLIENT_ID, client_secret: OIDC_CLIENT_SECRET, sub, sid }),
    });
    if (!response.ok) return "unavailable";
    const data = status.parse(await response.json());
    if (!data.active) return "inactive";
    if (data.protected !== true || data.sub !== sub || fingerprint(data.revision, data.groups) !== rights)
      return "changed";
    return "active";
  } catch {
    return "unavailable";
  }
}

/** Additional checks after the signed ID token and nonce have been verified by Better Auth. */
export async function nativeProof(token: string | undefined, claims: Record<string, unknown>, sub: string) {
  try {
    if (!token || decodeProtectedHeader(token).alg !== "RS256") return null;
    const { sid, mg_rev, auth_time, groups } = login.parse(claims);
    const checkedAt = new Date();
    if (auth_time * 1000 > checkedAt.getTime() + 30_000) return null;
    const authenticatedAt = new Date(Math.min(auth_time * 1000, checkedAt.getTime()));
    const expiresAt = new Date(authenticatedAt.getTime() + config().SESSION_HOURS * 3600_000);
    if (!(expiresAt > checkedAt)) return null;
    const rights = fingerprint(mg_rev, groups);
    if ((await check(sub, rights, sid)) !== "active") return null;
    return {
      oidcSid: sid,
      authenticatedAt,
      expiresAt,
      nativeRights: rights,
      nativeCheckedAt: checkedAt,
      nativeLogoutHint: encryptSecret(token),
    };
  } catch {
    return null;
  }
}

/** Local reviewed assignments, backup agent tokens and running jobs survive. */
export async function revokeNative(tx: Tx, userId: string) {
  await tx.update(users).set({ nativeRights: null, nativeCheckedAt: new Date() }).where(eq(users.id, userId));
  await tx.delete(sessions).where(eq(sessions.userId, userId));
}

export function nativeExpiry(checkedAt: Date, policy: StaffPolicy) {
  return checkedAt.getTime() + policy.maxAgeSeconds * 1000;
}

/**
 * The switcher checks the person. A browser also needs a fresh result for its own sid.
 * A slow check cannot advance a newer timestamp, undo a revocation or cross a staff revision.
 */
export async function recheckNative(
  db: Db,
  active: { id: string; policy: StaffPolicy },
  userId: string,
  sub: string,
  rights: string | null,
  checkedAt: Date | null,
  session?: { id: string; sid: string | null },
) {
  if (!rights || !checkedAt || (session && !session.sid)) return false;
  const start = new Date();
  const deadline = nativeExpiry(checkedAt, active.policy);
  if (start.getTime() < checkedAt.getTime() + Math.min(300_000, active.policy.maxAgeSeconds * 500))
    return true;
  const result = await check(sub, rights, session?.sid ?? undefined);
  if (result === "unavailable") return Date.now() < deadline;
  if (session && result === "inactive") {
    // An ended browser session does not disable other devices.
    await db.delete(sessions).where(eq(sessions.id, session.id));
    return false;
  }
  return db.transaction(async (tx) => {
    const [live] = await tx
      .select({ id: staffRevisions.id })
      .from(staffRevisions)
      .where(and(eq(staffRevisions.id, active.id), eq(staffRevisions.active, true)))
      .for("share");
    if (!live) return false;
    const [person] = await tx
      .select({ checked: users.nativeCheckedAt })
      .from(users)
      .where(and(eq(users.id, userId), eq(users.isAdmin, true), eq(users.nativeRights, rights)))
      .for("update");
    if (!person?.checked) return false;
    if (result !== "active") {
      if (person.checked <= start) await revokeNative(tx, userId);
      return false;
    }
    if (person.checked < start)
      await tx.update(users).set({ nativeCheckedAt: start }).where(eq(users.id, userId));
    if (session)
      await tx
        .update(sessions)
        .set({ nativeCheckedAt: start })
        .where(
          and(
            eq(sessions.id, session.id),
            eq(sessions.nativeRights, rights),
            lt(sessions.nativeCheckedAt, start),
          ),
        );
    return Date.now() < nativeExpiry(start, active.policy);
  });
}

/** Re-read the row after a slow check or concurrent revocation. */
export function liveNativeSession(active: { id: string; policy: StaffPolicy }) {
  return and(
    eq(users.nativeRights, sessions.nativeRights),
    gt(sessions.nativeCheckedAt, new Date(Date.now() - active.policy.maxAgeSeconds * 1000)),
    // A callback already in flight can finish after a signed logout deleted this browser's rows.
    sql`not exists(select 1 from ${nativeLogouts}
      where ${nativeLogouts.jti} = 'sid:' || ${users.id}::text || ':' || ${sessions.oidcSid}
      and ${nativeLogouts.expiresAt} > now())`,
    sql`exists(select 1 from ${staffRevisions} where ${staffRevisions.active} and ${staffRevisions.id} = ${active.id})`,
  );
}
