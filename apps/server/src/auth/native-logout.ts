import { eq } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import type { NativeLogout } from "@backup/shared/api/users";
import { config } from "../config";
import { decryptSecret } from "../core/crypto";
import { getDb } from "../db/client";
import { sessions } from "../db/schema";
import type { AppEnv } from "../http/env";
import { auth } from "./auth";

/** The account may have signed in on another device. Use only this session's encrypted hint. */
async function logoutForm(headers: Headers): Promise<NativeLogout | null> {
  const identity = await auth().api.getSession({ headers });
  if (!identity) return null;
  const [session] = await getDb()
    .select({ hint: sessions.nativeLogoutHint })
    .from(sessions)
    .where(eq(sessions.id, identity.session.id));
  if (!session?.hint) return null;
  const provider = (await auth().$context).socialProviders.find((item) => item.id === "oidc");
  const hint = decryptSecret(session.hint);
  const discovered = await provider?.createEndSessionURL?.({ idToken: hint });
  if (!discovered) return null;
  const { OIDC_ISSUER, APP_URL } = config();
  const url = new URL(discovered);
  if (url.origin !== new URL(OIDC_ISSUER).origin || url.username || url.password || url.hash) return null;
  url.searchParams.delete("id_token_hint");
  return {
    url: url.href,
    id_token_hint: hint,
    post_logout_redirect_uri: APP_URL + (config().IAM_NATIVE ? "/sign-in" : "/"),
  };
}

/** Better Auth still ends the local session and clears cookies when the provider is unavailable. */
export const nativeLogout: MiddlewareHandler<AppEnv> = async (c, next) => {
  const form = await logoutForm(c.req.raw.headers).catch(() => null);
  await next();
  if (!c.res.ok) return;
  // Discard the account-wide redirect. Only this browser's hint may leave the app.
  c.header("location", undefined);
  c.header("content-length", undefined);
  c.header("cache-control", "private, no-store");
  c.res = Response.json({ success: true, redirect: false, native: true, ...form });
};
