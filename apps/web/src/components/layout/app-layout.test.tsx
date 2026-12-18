import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Me } from "@backup/shared/api/users";
import { createAppRouter } from "@/router";
import { appSource, IDS, run } from "@/test-fixtures";
import { stubApi } from "@/test-utils";

const ME: Me = {
  id: IDS.run,
  email: "ada@example.org",
  name: "Ada Admin",
  image: null,
  isAdmin: true,
  isSuperadmin: true,
};

afterEach(() => vi.unstubAllGlobals());

function renderAt(path: string, superadmin = true) {
  stubApi({
    "GET /me": { body: { ...ME, isSuperadmin: superadmin } },
    "GET /auth-config": { body: { appName: "Example backup service", providerName: "Keycloak" } },
    [`GET /sources/${IDS.app}`]: {
      body: superadmin ? appSource() : { ...appSource(), config: null, agent: null },
    },
    [`GET /sources/${IDS.app}/snapshots`]: { body: { items: [] } },
    "GET /runs": { body: { items: [run()], total: 1 } },
    [`GET /runs/${IDS.run}`]: { body: { ...run(), log: [] } },
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createAppRouter({ history: createMemoryHistory({ initialEntries: [path] }), queryClient });
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

describe("app frame", () => {
  it("shows regular admins backup actions without settings or edit links", async () => {
    const user = userEvent.setup();
    renderAt(`/sources/${IDS.app}`, false);
    expect(await screen.findByRole("heading", { level: 1, name: "Handbook" })).toBeInTheDocument();
    const nav = screen.getByRole("navigation", { name: "Main" });
    expect(
      within(nav)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Dashboard", "Sources", "Runs"]);
    expect(screen.getByRole("link", { name: "Backup" })).toHaveAttribute("href", "/");
    expect(screen.queryByRole("link", { name: /Edit/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Back up now/ })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Open the administration" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^Ada Admin/ }));
    expect(screen.getByRole("menuitem", { name: "Settings" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Administration" })).not.toBeInTheDocument();
  });

  it("shows the navigation as text and where the page sits", async () => {
    renderAt(`/sources/${IDS.app}`);
    expect(await screen.findByRole("heading", { level: 1, name: "Handbook" })).toBeInTheDocument();
    const nav = screen.getByRole("navigation", { name: "Main" });
    expect(
      within(nav)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Dashboard", "Sources", "Runs"]);
    expect(nav.querySelector("svg")).toBeNull();
    expect(within(nav).getByRole("link", { name: "Sources" })).toHaveAttribute("aria-current", "page");
    expect(within(nav).getByRole("link", { name: "Dashboard" })).not.toHaveAttribute("aria-current");

    const crumbs = screen.getByRole("navigation", { name: "Breadcrumbs" });
    const parent = within(crumbs).getByRole("link", { name: "Sources" });
    expect(parent).toHaveAttribute("href", "/sources");
    // Only the sidebar item is the current page, not the breadcrumb that leads back.
    expect(parent).not.toHaveAttribute("aria-current");
    expect(await within(crumbs).findByText("Handbook")).toHaveAttribute("aria-current", "page");
  });

  it("keeps the list a link back when a source does not load", async () => {
    // No reply for this source: the page shows its error.
    renderAt(`/sources/${IDS.drive}`);
    const crumbs = await screen.findByRole("navigation", { name: "Breadcrumbs" });
    expect(within(crumbs).getByRole("link", { name: "Sources" })).toHaveAttribute("href", "/sources");
    expect(within(crumbs).getByText("Source details")).toHaveAttribute("aria-current", "page");
  });

  it("names a run by its source in the breadcrumbs", async () => {
    renderAt(`/runs/${IDS.run}`);
    expect(await screen.findByRole("heading", { level: 1, name: "Handbook" })).toBeInTheDocument();
    const crumbs = screen.getByRole("navigation", { name: "Breadcrumbs" });
    expect(within(crumbs).getByRole("link", { name: "Runs" })).toHaveAttribute("href", "/runs");
    expect(await within(crumbs).findByText("Handbook")).toHaveAttribute("aria-current", "page");
  });

  it("opens administration for superadmins and keeps the previous page with its filters", async () => {
    const user = userEvent.setup();
    const previous = "/runs?kind=backup";
    renderAt(previous);
    expect(await screen.findByRole("link", { name: "Open the administration" })).toHaveAttribute(
      "href",
      "/settings/target",
    );
    await user.click(screen.getByRole("button", { name: /^Ada Admin/ }));
    const item = screen.getByRole("menuitem", { name: "Administration" });
    expect(item).toHaveAttribute("href", "/settings/target");
    await user.click(item);
    const nav = await screen.findByRole("navigation", { name: "Administration" });
    expect(
      within(nav)
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toEqual(["Target", "Notifications", "Audit log", "Updates"]);
    expect(screen.getByRole("link", { name: "Close the administration" })).toHaveAttribute("href", previous);
    await user.click(screen.getByRole("button", { name: /^Ada Admin/ }));
    expect(screen.queryByRole("menuitem", { name: "Administration" })).not.toBeInTheDocument();
  });

  it("opens the person's settings from the user menu", async () => {
    const user = userEvent.setup();
    renderAt("/sources");
    await user.click(await screen.findByRole("button", { name: /^Ada Admin/ }));
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Appearance",
      "Settings",
      "Administration",
      "Keyboard shortcutsCtrl /",
      "Sign out",
    ]);
    await user.click(screen.getByRole("menuitem", { name: "Settings" }));
    expect(await screen.findByRole("heading", { level: 1, name: "My settings" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: /single letters/ })).toBeChecked();
    expect(screen.getByRole("link", { name: /Meldgrove/ })).toHaveAttribute(
      "href",
      "https://github.com/meldgrove/backup",
    );
    const crumbs = screen.getByRole("navigation", { name: "Breadcrumbs" });
    expect(within(crumbs).getByText("My settings")).toBeInTheDocument();
  });
});
