import { createRoute, type AnyRoute } from "@tanstack/react-router";
import { appRoute, requireSuperadmin } from "@/routes/app";
import { NotificationsPage } from "./notifications-page";

const notificationsRoute = createRoute({
  getParentRoute: () => appRoute,
  beforeLoad: requireSuperadmin(),
  path: "/settings/notifications",
  component: NotificationsPage,
});

export const routes: AnyRoute[] = [notificationsRoute];
