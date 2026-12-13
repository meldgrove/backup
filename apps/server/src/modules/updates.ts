import { Hono, type Context } from "hono";
import { messages as updateMessages } from "@meldgrove/ui/updates/core";
import { confirmedUpdateChannel, createUpdatesHandler } from "@meldgrove/ui/updates/server";
import { config } from "../config";
import { audit } from "../core/audit";
import { getDb } from "../db/client";
import type { AppEnv } from "../http/env";
import { requireSuperadmin } from "../http/middleware";
import { logger } from "../logger";

/**
 * Updates of the app, for superadmins in the web app (never agents or service
 * tokens): the status, a check, an installation and the channel, through
 * the Meldgrove Updater (docs/deployment.md, Automatic updates). The shared
 * handler asks the updater with UPDATER_TOKEN and answers as the update
 * button expects; the API's middleware has already checked the origin of
 * the POSTs and set no-store.
 */
/**
 * The shared handler's answer through Hono's context, so the headers that
 * middleware set before the route (x-request-id) stay on it.
 */
async function answer(c: Context<AppEnv>, response: Response | Promise<Response>) {
  const result = await response;
  return c.newResponse(result.body, result);
}

const router = new Hono<AppEnv>();

const updates = createUpdatesHandler(() => ({
  url: config().UPDATER_URL,
  token: config().UPDATER_TOKEN,
  appVersion: config().APP_VERSION ?? null,
  logger,
}));

router.get("/admin/updates", (c) => {
  requireSuperadmin(c);
  return answer(c, updates.respond("status"));
});

router.post("/admin/updates/check", (c) => {
  requireSuperadmin(c);
  return answer(c, updates.respond("check"));
});

router.post("/admin/updates/install", (c) => {
  requireSuperadmin(c);
  return answer(c, updates.respond("install", c.req.raw));
});

router.post("/admin/updates/channel", async (c) => {
  const actor = requireSuperadmin(c);
  const response = await updates.respond("channel", c.req.raw);
  const channel = await confirmedUpdateChannel(response);
  if (channel) {
    await audit(getDb(), actor, {
      action: "update.channel",
      entityType: "update",
      entityId: channel,
      summary: `Switched updates to ${updateMessages.en[channel]}`,
    });
  }
  return answer(c, response);
});

export default router;
