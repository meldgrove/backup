import { appIcons } from "@/app-icons";
import { useState } from "react";
import { createRoute, redirect } from "@tanstack/react-router";
import { z } from "zod";
import { LogIn } from "lucide-react";
import { Alert, AlertDescription } from "@meldgrove/ui/alert";
import { Button } from "@meldgrove/ui/button";
import { SignInPage as SignInLayout } from "@meldgrove/ui/sign-in-page";
import { Spinner } from "@meldgrove/ui/spinner";
import { signingOut } from "@/lib/query";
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
    unavailable: "The sign-in service is temporarily unavailable. Try again in a moment.",
    expired: "This sign-in attempt expired or is no longer valid. Start again.",
    retry: "Try again",
    logout: "Signed out of Backup. Sign out at the sign-in provider too before leaving this browser.",
    verify: "Verify your passkey, then choose the download again.",
  },
});

const searchSchema = z.object({
  redirect: z.string().optional().catch(undefined),
  error: z.string().optional().catch(undefined),
  checked: z.boolean().optional().catch(undefined),
  verify: z.coerce.string().optional().catch(undefined),
});

/** Only same-site paths, never another origin. */
export function safeRedirect(target: string | undefined): string {
  if (!target?.startsWith("/") || target.startsWith("//") || target.includes("\\")) return "/";
  const resolved = URL.parse(target, window.location.origin);
  if (
    !resolved ||
    resolved.origin !== window.location.origin ||
    resolved.pathname.startsWith("/sign-in") ||
    resolved.pathname.startsWith("//")
  )
    return "/";
  return target;
}

/** Display only known messages. A failed callback alone says nothing about access. */
export function signInIssue(error?: string) {
  if (
    !error ||
    ["login_required", "interaction_required", "account_selection_required", "consent_required"].includes(
      error,
    )
  )
    return null;
  if (error === "logout") return "logout";
  if (["state_not_found", "state_mismatch", "state_invalid", "expired"].includes(error)) return "expired";
  if (
    [
      "temporarily_unavailable",
      "server_error",
      "oauth_provider_not_found",
      "internal_server_error",
      "unavailable",
    ].includes(error)
  )
    return "unavailable";
  if (error === "access_denied") return "noAccess";
  return "failed";
}

function SignInPage() {
  const t = useT(messages);
  const config = useAuthConfig();
  const search = signInRoute.useSearch();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const issue = failed ? "unavailable" : signInIssue(search.error);

  const signIn = async () => {
    setPending(true);
    try {
      const result = await authClient.signIn.social({
        provider: "oidc",
        callbackURL: safeRedirect(search.redirect),
        errorCallbackURL: "/sign-in",
        ...(search.verify === "1" && { additionalParams: { prompt: "login", max_age: "0" } }),
      });
      if (!result.error) return; // The browser is leaving for the provider.
    } catch {
      // A network failure has no response. Keep the retry button usable.
    }
    setPending(false);
    setFailed(true);
  };

  return (
    <SignInLayout
      app={{ name: config?.appName || DEFAULT_APP_NAME, icon: appIcons.backup }}
      tagline={t("description")}
      repositoryUrl={REPOSITORY_URL}
    >
      {issue ? (
        <Alert variant="destructive">
          <AlertDescription>{t(issue)}</AlertDescription>
        </Alert>
      ) : null}
      {search.verify === "1" ? (
        <Alert>
          <AlertDescription>{t("verify")}</AlertDescription>
        </Alert>
      ) : null}
      <Button type="button" onClick={() => void signIn()} disabled={pending}>
        {pending ? <Spinner /> : <LogIn />}
        {issue && issue !== "noAccess" && issue !== "logout"
          ? t("retry")
          : config
            ? t("signInWith", { name: config.providerName })
            : t("signInSso")}
      </Button>
    </SignInLayout>
  );
}

export const signInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/sign-in",
  validateSearch: searchSchema,
  beforeLoad: async ({ search, preload }) => {
    if (search.verify === "1") return;
    // Signed in already: go on to the app. A plain request, so a 401 doesn't trigger the sign-out handling.
    const response = await fetch(apiUrl("/me"), {
      credentials: "same-origin",
      headers: { accept: "application/json" },
    }).catch(() => null);
    if (response?.ok) throw redirect({ href: safeRedirect(search.redirect), replace: true });
    if (preload || signingOut || !search.redirect || search.error) return;
    // A protected page sent us here. Return through this guard once, even
    // when the browser refuses the new session cookie. Never retry a callback.
    if (search.checked || response?.status !== 401) return;
    const target = safeRedirect(search.redirect);
    const callbackURL = "/sign-in?" + new URLSearchParams({ redirect: target, checked: "true" });
    const result = await authClient.signIn
      .social({
        provider: "oidc",
        callbackURL,
        errorCallbackURL: callbackURL,
        disableRedirect: true,
        additionalParams: { prompt: "none" },
      })
      .catch(() => null);
    if (result?.data?.url) throw redirect({ href: result.data.url, replace: true, reloadDocument: true });
    throw redirect({ to: "/sign-in", search: { redirect: target, error: "unavailable" }, replace: true });
  },
  component: SignInPage,
});
