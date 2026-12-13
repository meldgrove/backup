import { and, eq, gt } from "drizzle-orm";
import type { Db } from "../db/client";
import { accounts, sessions, users } from "../db/schema";
import { currentPolicy } from "./policy";
import { auth } from "./auth";
import { liveNativeSession, nativeExpiry, recheckNative } from "./native";
import type { UserPrincipal } from "./principal";

/** The signed-in person of a browser request (session cookie), or null. */
export async function resolveSession(db: Db, headers: Headers): Promise<UserPrincipal | null> {
  const session = await auth().api.getSession({ headers });
  if (!session) return null;
  const active = await currentPolicy(db);
  if (!active) return null;
  const native = active.policy.mode === "native";
  if (native) {
    const [bound] = await db
      .select({
        sid: sessions.oidcSid,
        rights: sessions.nativeRights,
        checkedAt: sessions.nativeCheckedAt,
        sub: accounts.accountId,
      })
      .from(sessions)
      .innerJoin(accounts, and(eq(accounts.userId, sessions.userId), eq(accounts.providerId, "oidc")))
      .where(
        and(
          eq(sessions.id, session.session.id),
          eq(sessions.staffRevision, active.id),
          gt(sessions.expiresAt, new Date()),
        ),
      );
    if (
      !bound ||
      !(await recheckNative(db, active, session.session.userId, bound.sub, bound.rights, bound.checkedAt, {
        id: session.session.id,
        sid: bound.sid,
      }))
    )
      return null;
  }
  const [row] = await db
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
      image: users.image,
      isAdmin: users.isAdmin,
      isSuperadmin: users.isSuperadmin,
      checkedAt: sessions.nativeCheckedAt,
      authenticated: sessions.authenticatedAt,
      expiresAt: sessions.expiresAt,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(
      and(
        eq(sessions.id, session.session.id),
        eq(sessions.staffRevision, active.id),
        gt(sessions.expiresAt, new Date()),
        native ? liveNativeSession(active) : undefined,
      ),
    );
  if (!row || !row.isAdmin) return null;
  const { checkedAt, authenticated, expiresAt, ...person } = row;
  if (!native) return { kind: "user", ...person };
  if (!authenticated || !checkedAt) return null;
  return {
    kind: "user",
    ...person,
    authenticatedAt: authenticated.getTime(),
    accessUntil: Math.min(nativeExpiry(checkedAt, active.policy), expiresAt.getTime()),
  };
}

/** Who makes a request: the session cookie's person, or null. Agents use their own routes (/api/agent). */
export async function resolvePrincipal(db: Db, headers: Headers): Promise<UserPrincipal | null> {
  return resolveSession(db, headers);
}
