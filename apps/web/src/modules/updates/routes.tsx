import { createRoute, type AnyRoute } from "@tanstack/react-router";
import { appRoute, requireSuperadmin } from "@/routes/app";
import { UpdatesPage } from "./updates-page";

const updatesRoute = createRoute({
  getParentRoute: () => appRoute,
  path: "/admin/updates",
  beforeLoad: requireSuperadmin(),
  component: UpdatesPage,
});

export const routes: AnyRoute[] = [updatesRoute];
