import { requireAdmin, requireSuperadmin } from "../../http/middleware";
import { audit } from "../../core/audit";
import { getDb } from "../../db/client";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { config } from "../../config";
import { getPool } from "../../db/client";
import { switchIdentity, switchAccess } from "../../switch-access";
import type { AppEnv } from "../../http/env";
import { switcher } from "./service";
function links() {
  const cfg = config();
  return switcher(
    getPool(),
    {
      app: "backups",
      origin: cfg.APP_URL,
      hub: cfg.HUB_ORIGIN,
      issuer: cfg.OIDC_ISSUER,
      key: cfg.AUTH_SECRET,
    },
    switchAccess,
  );
}
export const switcherHooks = new Hono<AppEnv>();
switcherHooks.post("/", bodyLimit({ maxSize: 2048 }), async (c) => {
  c.header("Cache-Control", "no-store");
  if (
    c.req.header("origin") ||
    c.req.header("cookie") ||
    !c.req.header("content-type")?.startsWith("application/json")
  )
    return c.json({ ok: false }, 403);
  const result = await links().receive(
    c.req.header("x-meldgrove-origin"),
    c.req.header("x-meldgrove-destination"),
    await c.req.json().catch(() => null),
  );
  return result ? c.json(result) : c.json({ ok: false }, 403);
});
const api = new Hono<AppEnv>();
api.use("/switcher*", async (c, next) => {
  c.header("Cache-Control", "private, no-store");
  await next();
});
api.get("/switcher", async (c) => {
  const actor = requireAdmin(c);
  return c.json({ applications: await links().list(await switchIdentity(String(actor.id))) });
});
api.get("/switcher/settings", async (c) => {
  requireSuperadmin(c);
  return c.json({ peers: await links().status() });
});
api.post("/switcher", async (c) => {
  const actor = requireSuperadmin(c);
  const result = await links().change(
    await switchIdentity(String(actor.id)),
    await c.req.json().catch(() => null),
  );
  if (!result) return c.json({ ok: false }, 403);
  await audit(getDb(), actor, {
    action: "switcher." + result.action,
    entityType: "application",
    entityId: "hub",
    summary: "Hub app switcher " + result.action,
  });
  return c.json(result);
});
export default api;
