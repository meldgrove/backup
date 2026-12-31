import { and, eq, lt } from "drizzle-orm";
import type { Context } from "hono";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";
import { config } from "../config";
import { SIGNING_ALGORITHMS } from "../core/signing";
import { getDb } from "../db/client";
import { nativeLogouts, sessions, staffRevisions } from "../db/schema";
import type { AppEnv } from "../http/env";
import { revokeNative } from "./native";
import { configured } from "./policy";

const text = z
  .string()
  .min(1)
  .max(255)
  .refine((value) => !value.includes("\0"));
const logout = z.object({
  sub: text,
  sid: text.optional(),
  jti: text,
  nonce: z.never().optional(),
  events: z.object({ "http://schemas.openid.net/event/backchannel-logout": z.strictObject({}) }),
});

let keys: { issuer: string; jwks: ReturnType<typeof createRemoteJWKSet> } | undefined;
async function signingKeys(issuer: string) {
  if (keys?.issuer === issuer) return keys.jwks;
  const response = await fetch(issuer + "/.well-known/openid-configuration", {
    redirect: "error",
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok) throw new Error("IAM discovery failed");
  const metadata = z.object({ issuer: z.literal(issuer), jwks_uri: z.url() }).parse(await response.json());
  const url = new URL(metadata.jwks_uri);
  if (url.origin !== issuer || url.username || url.password) throw new Error("Unexpected signing key origin");
  keys = { issuer, jwks: createRemoteJWKSet(url) };
  return keys.jwks;
}

async function verify(token: string) {
  const { OIDC_ISSUER: issuer, OIDC_CLIENT_ID: audience, IAM_BUNDLED } = config();
  const { payload, protectedHeader } = await jwtVerify(token, await signingKeys(issuer), {
    issuer,
    audience,
    algorithms: SIGNING_ALGORITHMS,
    typ: IAM_BUNDLED ? undefined : "logout+jwt",
    requiredClaims: ["iat", "jti", "sub"],
    maxTokenAge: "2 minutes",
    clockTolerance: 5,
  });
  if (IAM_BUNDLED) {
    const { typ } = protectedHeader;
    if (typ !== undefined && !["JWT", "logout+jwt"].includes(typ)) throw new Error("Invalid logout type");
    const id = z.string().regex(/^\d{1,32}$/);
    return logout.extend({ sub: id, sid: id, exp: z.int().gt(Date.now() / 1000) }).parse(payload);
  }
  return logout.parse(payload);
}

/** IAM signs out a browser by sid. A subject-only event removes every browser and switcher access. */
export async function backchannel(c: Context<AppEnv>) {
  if (!c.req.header("content-type")?.startsWith("application/x-www-form-urlencoded"))
    return c.body(null, 400);
  const fields = new URLSearchParams(await c.req.text()).getAll("logout_token");
  if (fields.length !== 1 || !fields[0]) return c.body(null, 400);
  const claims = await verify(fields[0]).catch(() => null);
  if (!claims) return c.body(null, 400);
  await getDb().transaction(async (tx) => {
    const [active] = await tx
      .select()
      .from(staffRevisions)
      .where(eq(staffRevisions.active, true))
      .for("share");
    if (!active || active.policy.mode !== "native" || !configured(active.policy)) return;
    await tx.delete(nativeLogouts).where(lt(nativeLogouts.expiresAt, new Date()));
    const [first] = await tx
      .insert(nativeLogouts)
      .values({ jti: "event:" + claims.jti, expiresAt: new Date(Date.now() + 300_000) })
      .onConflictDoNothing()
      .returning();
    if (!first) return;
    const link = active.links.find((item) => item.subject === claims.sub);
    if (!link) return;
    if (claims.sid) {
      // Remember the ended browser through the longest possible lifetime of an in-flight sign-in.
      await tx
        .insert(nativeLogouts)
        .values({
          jti: "sid:" + link.userId + ":" + claims.sid,
          expiresAt: new Date(Date.now() + 12 * 3600_000),
        })
        .onConflictDoNothing();
      await tx
        .delete(sessions)
        .where(and(eq(sessions.oidcSid, claims.sid), eq(sessions.userId, link.userId)));
    } else await revokeNative(tx, link.userId);
  });
  return c.body(null, 200);
}
