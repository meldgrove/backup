import { createAuthClient } from "better-auth/react";
import { nativeLogoutSchema } from "@backups/shared/api/users";

/**
 * Sign-in and sign-out (server: /api/auth). The only sign-in is single
 * sign-on through the generic OAuth provider "oidc". Better Auth 1.7 serves
 * generic OAuth providers through the standard social sign-in, so no client
 * plugin is needed: `authClient.signIn.social({ provider: "oidc" })`.
 */
export const authClient = createAuthClient({ basePath: "/api/auth" });

/** Return to the same page. Never replay a privileged mutation automatically. */
export async function verifyPasskey() {
  const { pathname, search, hash } = window.location;
  await authClient.signIn.social({
    provider: "oidc",
    callbackURL: pathname + search + hash,
    errorCallbackURL: "/sign-in",
    additionalParams: { prompt: "login", max_age: "0" },
  });
}

/** Leave other browsers alone and send the ID token in the form body only. */
export function finishSignOut(data: unknown) {
  const parsed = nativeLogoutSchema.safeParse(data);
  if (!parsed.success) {
    const incomplete = typeof data === "object" && data && "native" in data && data.native;
    window.location.assign(incomplete ? "/sign-in?error=logout" : "/sign-in");
    return;
  }
  const { url, ...parameters } = parsed.data;
  const form = document.createElement("form");
  form.method = "post";
  form.action = url;
  for (const [name, value] of Object.entries(parameters)) {
    const field = document.createElement("input");
    field.type = "hidden";
    field.name = name;
    field.value = value;
    form.append(field);
  }
  document.body.append(form);
  form.submit();
}
