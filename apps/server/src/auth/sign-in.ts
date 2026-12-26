import { AsyncLocalStorage } from "node:async_hooks";
import { getOAuthState } from "better-auth/api";
import { and, eq } from "drizzle-orm";
import { config } from "../config";
import { encryptSecret } from "../core/crypto";
import { audit } from "../core/audit";
import { getDb } from "../db/client";
import { sessions, staffRevisions, users, type StaffPolicy } from "../db/schema";
import { configured, currentPolicy } from "./policy";
import { nativeProof } from "./native";

type Proof = {
  userId: string;
  revision: string;
  expiresAt: Date;
  nativeLogoutHint?: string;
  native?: Awaited<ReturnType<typeof nativeProof>>;
};
// Scope the proof to one redirect callback. Neither account rows nor the
// browser supply a token for the session hook, even on parallel sign-ins.
const proofs = new AsyncLocalStorage<{ staff?: Proof }>();
export function withStaffRequest<T>(run: () => T): T {
  return proofs.run({}, run);
}

export async function sessionProof(userId: string) {
  const proof = proofs.getStore()?.staff;
  if (!proof || proof.userId !== userId || proof.expiresAt <= new Date()) return null;
  return (await currentPolicy(getDb()))?.id === proof.revision ? proof : null;
}

/** Read the verified ID token only inside Better Auth's OIDC profile hook. */
function claimsOf(token: string | undefined) {
  const payload = token?.split(".")[1];
  if (!payload) return null;
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return typeof claims === "object" && claims !== null ? (claims as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A dotted claim name can refer to a nested provider attribute. */
function readClaim(claims: Record<string, unknown>, name: string): unknown {
  if (Object.hasOwn(claims, name)) return claims[name];
  let value: unknown = claims;
  for (const part of name.split(".")) {
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, part)) return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

async function groupRole(policy: StaffPolicy, claims: Record<string, unknown>, accessToken?: string) {
  let profile = claims;
  if (policy.source === "userinfo") {
    if (!accessToken) return false;
    const discovery = await fetch(policy.issuer.replace(/\/+$/, "") + "/.well-known/openid-configuration", {
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (!discovery.ok) return null;
    const metadata = (await discovery.json()) as { issuer?: unknown; userinfo_endpoint?: unknown };
    if (metadata.issuer !== policy.issuer || typeof metadata.userinfo_endpoint !== "string") return false;
    const url = new URL(metadata.userinfo_endpoint);
    if (url.protocol !== "https:" && (url.protocol !== "http:" || config().NODE_ENV === "production"))
      return false;
    const response = await fetch(url, {
      headers: { authorization: "Bearer " + accessToken, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return null;
    profile = (await response.json()) as Record<string, unknown>;
    if (profile.sub !== claims.sub) return false;
  }
  const groups = readClaim(profile, config().OIDC_GROUPS_CLAIM);
  if (!Array.isArray(groups) || !groups.every((item) => typeof item === "string")) return false;
  if (config().superadminGroups.some((group) => groups.includes(group))) return "superadmin";
  return config().adminGroups.some((group) => groups.includes(group)) ? "admin" : false;
}

/**
 * Better Auth verifies the ID token against discovery, JWKS and nonce.
 * Also pin the issuer to the reviewed configuration and require the exact
 * subject link. A provider email never selects or changes an app user.
 */
export async function staffProfile(tokens: { idToken?: string; accessToken?: string }) {
  const request = proofs.getStore();
  const state = await getOAuthState();
  const revision = state?.serverContext?.staffRevision;
  const claims = claimsOf(tokens.idToken);
  if (!request || !claims || typeof revision !== "string") return null;
  const { iss, sub, iat, exp, aud, azp } = claims;
  const db = getDb();
  const active = await currentPolicy(db);
  if (
    !active ||
    active.id !== revision ||
    active.policy.issuer !== iss ||
    typeof sub !== "string" ||
    !sub ||
    typeof iat !== "number" ||
    typeof exp !== "number" ||
    iat > Date.now() / 1000 + 30 ||
    (((Array.isArray(aud) && aud.length > 1) || azp !== undefined) && azp !== active.policy.clientId)
  )
    return null;
  const policy = active.policy;
  let failure: "expired" | "access_denied" | "unavailable" | null = null;
  const native =
    policy.mode === "native"
      ? await nativeProof(tokens.idToken, claims, sub, (reason) => {
          failure = reason;
        })
      : null;
  if (policy.mode === "native" && !native) return failure;
  const expiresAt =
    native?.expiresAt ??
    new Date(Math.min(exp, iat + policy.maxAgeSeconds, Date.now() / 1000 + policy.maxAgeSeconds) * 1000);
  const role =
    expiresAt > new Date() &&
    (policy.mode !== "groups"
      ? "local"
      : await groupRole(policy, claims, tokens.accessToken).catch(() => null));
  return db.transaction(async (tx) => {
    const [live] = await tx
      .select()
      .from(staffRevisions)
      .where(and(eq(staffRevisions.id, revision), eq(staffRevisions.active, true)))
      .for("share");
    if (!live || !configured(live.policy)) return null;
    const link = live.links.find((item) => item.subject === sub);
    if (!link) return "access_denied" as const;
    const [user] = await tx.select().from(users).where(eq(users.id, link.userId)).for("update");
    if (!user || user.adminSource !== (policy.mode === "groups" ? "group" : "local")) return null;
    if (!role) {
      await tx.delete(sessions).where(eq(sessions.userId, user.id));
      if (policy.mode === "groups")
        await tx
          .update(users)
          .set({ isAdmin: false, isSuperadmin: false, directoryExpiresAt: null, updatedAt: new Date() })
          .where(eq(users.id, user.id));
      await audit(tx, null, {
        action: "staff.denied",
        entityType: "user",
        entityId: user.id,
        summary: "Ended administrator sessions after a failed access check",
      });
      if (expiresAt <= new Date()) return "expired" as const;
      return role === null ? ("unavailable" as const) : ("access_denied" as const);
    }
    if (policy.mode === "groups") {
      const isSuperadmin = role === "superadmin";
      await tx
        .update(users)
        .set({ isAdmin: true, isSuperadmin, directoryExpiresAt: expiresAt, updatedAt: new Date() })
        .where(eq(users.id, user.id));
      if (!user.isAdmin || user.isSuperadmin !== isSuperadmin) {
        await tx.delete(sessions).where(eq(sessions.userId, user.id));
        await audit(tx, null, {
          action: "staff.verified",
          entityType: "user",
          entityId: user.id,
          summary: isSuperadmin ? "Verified superadmin membership" : "Verified admin membership",
        });
      }
    } else if (!user.isAdmin || user.isSuperadmin !== (link.role === "superadmin"))
      return "access_denied" as const;
    if (native) {
      if (user.nativeCheckedAt && user.nativeCheckedAt > native.nativeCheckedAt) return null;
      if (user.nativeRights && user.nativeRights !== native.nativeRights)
        await tx.delete(sessions).where(eq(sessions.userId, user.id));
      await tx
        .update(users)
        .set({ nativeRights: native.nativeRights, nativeCheckedAt: native.nativeCheckedAt })
        .where(eq(users.id, user.id));
    }
    request.staff = {
      userId: user.id,
      revision,
      expiresAt,
      native,
      nativeLogoutHint:
        native?.nativeLogoutHint ?? (tokens.idToken ? encryptSecret(tokens.idToken) : undefined),
    };
    return {
      sub,
      id: sub,
      email: user.email,
      emailVerified: false,
      name: user.name,
      image: user.image ?? undefined,
    };
  });
}
