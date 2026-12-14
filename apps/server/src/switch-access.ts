import { and, eq, type SQL } from "drizzle-orm";
import { z } from "zod";
import { config } from "./config";
import { configured } from "./auth/policy";
import { recheckNative } from "./auth/native";
import { getDb } from "./db/client";
import { accounts, staffRevisions, users } from "./db/schema";

type Identity = { issuer: string; subject: string };

// The reviewed binding must still match the local user and OIDC account.
// Directory admission expires with the verified claims, not with a cookie.
async function reviewed(where: SQL) {
  const [row] = await getDb()
    .select({
      user: users,
      subject: accounts.accountId,
      policy: staffRevisions.policy,
      revision: staffRevisions.id,
      links: staffRevisions.links,
    })
    .from(users)
    .innerJoin(accounts, and(eq(accounts.userId, users.id), eq(accounts.providerId, "oidc")))
    .innerJoin(staffRevisions, eq(staffRevisions.active, true))
    .where(and(where, eq(users.isAdmin, true)));
  if (!row || !configured(row.policy)) return null;
  const { user, subject, policy, links } = row;
  const link = links.find((item) => item.userId === user.id && item.subject === subject);
  if (!link) return null;
  if (policy.mode === "groups") {
    if (user.adminSource !== "group" || !user.directoryExpiresAt) return null;
  } else if (user.adminSource !== "local" || user.isSuperadmin !== (link.role === "superadmin")) return null;
  return row;
}

// Only an expired external group check can be refreshed for a shortcut.
// A denied login removes isAdmin and clears the expiry.
export async function expiredSwitchGroups(identity: Identity): Promise<string[]> {
  const row = await reviewed(eq(accounts.accountId, identity.subject));
  const settings = config();
  if (
    !row ||
    row.policy.mode !== "groups" ||
    row.policy.issuer !== identity.issuer ||
    !row.user.directoryExpiresAt ||
    row.user.directoryExpiresAt > new Date() ||
    settings.OIDC_GROUPS_CLAIM !== "groups"
  )
    return [];
  return [...settings.adminGroups, ...settings.superadminGroups].filter((path) => path.startsWith("/"));
}

async function assignment(where: SQL) {
  const row = await reviewed(where);
  if (!row) return null;
  const { user, subject, policy } = row;
  if (policy.mode === "groups" && (!user.directoryExpiresAt || user.directoryExpiresAt <= new Date()))
    return null;
  if (
    policy.mode === "native" &&
    !(await recheckNative(
      getDb(),
      { id: row.revision, policy },
      user.id,
      subject,
      user.nativeRights,
      user.nativeCheckedAt,
    ))
  )
    return null;
  return { identity: { issuer: policy.issuer, subject }, superadmin: user.isSuperadmin };
}

export async function switchIdentity(userId: string): Promise<Identity | null> {
  if (!z.uuid().safeParse(userId).success) return null;
  return (await assignment(eq(users.id, userId)))?.identity ?? null;
}

export async function switchAccess(identity: Identity): Promise<"superadmin" | "user" | null> {
  const match = await assignment(eq(accounts.accountId, identity.subject));
  if (!match || match.identity.issuer !== identity.issuer) return null;
  return match.superadmin ? "superadmin" : "user";
}
