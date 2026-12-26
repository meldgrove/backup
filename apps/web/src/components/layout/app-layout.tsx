import { appIcons } from "@/app-icons";
import { useApplications } from "@/hooks/use-switcher";
import { useEffect } from "react";
import { Link, Outlet, useRouter, useRouterState } from "@tanstack/react-router";
import { AppFrame, type FrameLink, type NavGroup } from "@meldgrove/ui/app-frame";
import { UpdateButton } from "@meldgrove/ui/updates";
import { useMe } from "@/hooks/use-me";
import { useTheme } from "@/lib/theme";
import { authClient, finishSignOut } from "@/lib/auth-client";
import { DEFAULT_APP_NAME, useAuthConfig } from "@/lib/auth-config";
import { clearForSignOut } from "@/lib/query";
import { common } from "@/i18n/common";
import { defineMessages, useT } from "@/i18n";
import { breadcrumbsFor, NAVIGATION, navMessages, PREFERENCES_PATH, recordOf } from "@/app/navigation";
import { useRecordName } from "@/app/record-name";
import { messages as preferencesMessages } from "@/modules/preferences/messages";
import { messages as sourceMessages } from "@/modules/sources/messages";
import { AdminUpdates } from "@/modules/updates/updates";

const messages = defineMessages({
  en: {
    admin: "Admin",
    superadmin: "Superadmin",
  },
});

/**
 * TanStack Router's link for the frame: every other prop goes on to the <a>.
 * Exact, so that the router marks only the page itself as current, not the
 * breadcrumb of its parent; the frame marks the sidebar item.
 */
const AppLink: FrameLink = ({ href, ...props }) => (
  <Link to={href} activeOptions={{ exact: true }} {...props} />
);

/** The signed-in application frame: @meldgrove/ui's AppFrame with the navigation of Backup. */
export function AppLayout() {
  const me = useMe();
  const applications = useApplications();
  const m = useT(messages);
  const t = useT(navMessages);
  const tCommon = useT(common);
  const tSources = useT(sourceMessages);
  const tPreferences = useT(preferencesMessages);
  const router = useRouter();
  const { pathname, href } = useRouterState({ select: (state) => state.location });
  const record = useRecordName(recordOf(pathname));
  const { theme, setTheme } = useTheme();
  const appName = useAuthConfig()?.appName || DEFAULT_APP_NAME;
  useEffect(() => {
    document.title = appName;
  }, [appName]);

  const nav: NavGroup[] = NAVIGATION.filter((group) => group.key !== "settings" || me.isSuperadmin).map(
    (group) => ({
      label: t(group.key),
      admin: group.key === "settings",
      items: group.items.map((item) => ({ label: t(item.key), href: item.to, shortcut: item.shortcut })),
    }),
  );
  const breadcrumbs = breadcrumbsFor(pathname, {
    items: nav.flatMap((group) => group.items),
    labels: {
      newSource: tSources("chooseTitle"),
      edit: tCommon("edit"),
      preferences: tPreferences("title"),
      source: t("sourceDetails"),
      run: t("runDetails"),
    },
    record,
  });

  const signOut = async () => {
    const result = await authClient.signOut({ disableRedirect: true });
    clearForSignOut();
    finishSignOut(result.data);
  };

  return (
    <AdminUpdates appName={appName}>
      {/* No `search`: the API has no text search, so the search offers the pages. */}
      <AppFrame
        applications={applications}
        app={{ name: DEFAULT_APP_NAME, icon: appIcons.backup }}
        nav={nav}
        pathname={href}
        link={AppLink}
        navigate={(href) => void router.navigate({ href })}
        user={{
          name: me.name || me.email,
          email: me.email,
          detail: me.isSuperadmin ? m("superadmin") : m("admin"),
          image: me.image,
        }}
        theme={theme}
        onThemeChange={setTheme}
        settingsHref={PREFERENCES_PATH}
        onSignOut={() => void signOut()}
        breadcrumbs={breadcrumbs}
        headerEnd={me.isSuperadmin ? <UpdateButton /> : null}
      >
        <Outlet />
      </AppFrame>
    </AdminUpdates>
  );
}
