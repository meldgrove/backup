import { appIcons } from "@/app-icons";
import { useState } from "react";
import { createRoute, redirect } from "@tanstack/react-router";
import { z } from "zod";
import { LogIn } from "lucide-react";
import { Alert, AlertDescription } from "@meldgrove/ui/alert";
import { Button } from "@meldgrove/ui/button";
import { SignInPage as SignInLayout } from "@meldgrove/ui/sign-in-page";
import { Spinner } from "@meldgrove/ui/spinner";
import { authClient } from "@/lib/auth-client";
import { DEFAULT_APP_NAME, useAuthConfig } from "@/lib/auth-config";
import { apiUrl } from "@/lib/api";
import { REPOSITORY_URL } from "@/lib/repository";
import { defineMessages, useT } from "@/i18n";
import { rootRoute } from "./root";

const messages = defineMessages({
  en: {
    description: "Back up what your organization cannot lose.",
    signInWith: "Sign in with {name}",
    signInSso: "Sign in",
    noAccess: "This account has no access. Only admins of this app can sign in.",
    failed: "Sign-in failed. Try again.",
    logout: "Signed out of Backups. Sign out of IAM too before leaving this browser.",
    verify: "Verify your passkey, then choose the download again.",
  },
});

const searchSchema = z.object({
  redirect: z.string().optional().catch(undefined),
  error: z.string().optional().catch(undefined),
  verify: z.coerce.string().optional().catch(undefined),
});

/** Only same-site paths, never another origin. */
export function safeRedirect(target: string | undefined): string {
  if (!target?.startsWith("/") || target.startsWith("//") || target.includes("\\")) return "/";
  const resolved = URL.parse(target, window.location.origin);
  if (!resolved || resolved.origin !== window.location.origin || resolved.pathname.startsWith("/sign-in"))
    return "/";
  return target;
}

function SignInPage() {
  const t = useT(messages);
  const config = useAuthConfig();
  const search = signInRoute.useSearch();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  const signIn = async () => {
    setPending(true);
    setFailed(false);
    // Better Auth 1.7 serves generic OAuth providers through the social sign-in.
    const result = await authClient.signIn.social({
      provider: "oidc",
      callbackURL: safeRedirect(search.redirect),
      errorCallbackURL: "/sign-in",
      ...(search.verify === "1" && { additionalParams: { prompt: "login", max_age: "0" } }),
    });
    // On success the browser leaves for the identity provider.
    if (result.error) {
      setPending(false);
      setFailed(true);
    }
  };

  return (
    <SignInLayout
      app={{ name: config?.appName || DEFAULT_APP_NAME, icon: appIcons.backups }}
      tagline={t("description")}
      repositoryUrl={REPOSITORY_URL}
    >
      {search.error ? (
        <Alert variant="destructive">
          <AlertDescription>{t(search.error === "logout" ? "logout" : "noAccess")}</AlertDescription>
        </Alert>
      ) : null}
      {search.verify === "1" ? (
        <Alert>
          <AlertDescription>{t("verify")}</AlertDescription>
        </Alert>
      ) : null}
      {failed ? (
        <Alert variant="destructive">
          <AlertDescription>{t("failed")}</AlertDescription>
        </Alert>
      ) : null}
      <Button type="button" onClick={() => void signIn()} disabled={pending}>
        {pending ? <Spinner /> : <LogIn />}
        {config ? t("signInWith", { name: config.providerName }) : t("signInSso")}
      </Button>
    </SignInLayout>
  );
}

export const signInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/sign-in",
  validateSearch: searchSchema,
  beforeLoad: async ({ search }) => {
    if (search.verify === "1") return;
    // Signed in already: go on to the app. A plain request, so a 401 doesn't trigger the sign-out handling.
    const response = await fetch(apiUrl("/me"), {
      credentials: "same-origin",
      headers: { accept: "application/json" },
    }).catch(() => null);
    if (response?.ok) throw redirect({ to: safeRedirect(search.redirect) });
  },
  component: SignInPage,
});
