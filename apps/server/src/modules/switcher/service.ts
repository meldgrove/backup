import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { expiredSwitchGroups } from "../../switch-access";

const secret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const identity = z.strictObject({ issuer: z.string().min(1).max(1024), subject: z.string().min(1).max(512) });
type Identity = z.infer<typeof identity>;
const message = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("connect"),
    code: secret,
    until: z.number().int(),
    proof: secret,
    identity,
  }),
  z.strictObject({ action: z.literal("check"), token: secret, identity }),
  z.strictObject({ action: z.literal("disconnect"), token: secret }),
]);
const originSchema = z.string().refine((value) => {
  const url = URL.parse(value);
  return url?.protocol === "https:" && url.origin === value;
});
const menu = z.strictObject({
  applications: z
    .array(
      z.strictObject({
        id: z.enum(["hub", "crm", "event", "helpdesk", "iam", "backup", "backups"]),
        name: z.string().min(1).max(64),
        origin: originSchema,
      }),
    )
    .max(5),
});
const random = () => randomBytes(32).toString("base64url");
type Settings = { app: string; origin: string; issuer: string; hub?: string | undefined; key: string };
type Access = (person: Identity) => Promise<"superadmin" | "user" | null>;

// Hub knows one credential per connected installation. This side stores only
// a random salt. Neither staff sessions nor data-access tokens cross the link.
export function switcher(db: Pool, settings: Settings, access: Access) {
  const { app, origin, hub, issuer } = settings;
  // Version 2 uses this identifier both on the wire and in the HMAC.
  // Changing it would invalidate existing links and break older Hub servers.
  const wireApp = "backups";
  const enabled =
    !!issuer &&
    !!hub &&
    origin !== hub &&
    originSchema.safeParse(origin).success &&
    originSchema.safeParse(hub).success;
  const binding = [origin, hub, issuer];
  function derive(...parts: string[]) {
    return createHmac("sha256", settings.key)
      .update(JSON.stringify(["switcher-v2", wireApp, ...binding, ...parts]))
      .digest("base64url");
  }
  async function current() {
    if (!enabled) return null;
    const { rows } = await db.query<{ proof: string }>(
      "SELECT proof FROM switcher_pairs WHERE origin=$1 AND peer=$2 AND issuer=$3 AND id='hub'",
      binding,
    );
    const salt = rows[0]?.proof;
    return salt ? { salt, token: derive("token", salt) } : null;
  }
  async function send(body: object): Promise<unknown> {
    if (!enabled) return null;
    try {
      const response = await fetch(hub + "/api/v1/hooks/switcher", {
        method: "POST",
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        signal: AbortSignal.timeout(4500),
        headers: {
          "content-type": "application/json",
          "x-meldgrove-origin": origin,
          "x-meldgrove-destination": hub,
        },
        body: JSON.stringify({ ...body, app: wireApp }),
      });
      if (response.ok && response.headers.get("content-type")?.startsWith("application/json"))
        return await response.json();
    } catch {
      /* Hub can be offline without blocking this app. */
    }
    return null;
  }
  async function list(person: Identity | null) {
    const token = (await current())?.token;
    if (!token || !person || person.issuer !== issuer || !(await access(person))) return [];
    const reply = menu.safeParse(await send({ action: "list", token, identity: person }));
    if (!reply.success || token !== (await current())?.token || !(await access(person))) return [];
    return reply.data.applications.filter(
      (link) =>
        link.id !== app &&
        link.id !== wireApp &&
        link.origin !== origin &&
        (link.id !== "hub" || link.origin === hub),
    );
  }
  async function status() {
    return enabled ? [{ id: "hub", origin: hub, connected: !!(await current()) }] : [];
  }
  async function change(person: Identity | null, input: unknown) {
    const cmd = z.strictObject({ action: z.enum(["offer", "disconnect"]) }).safeParse(input);
    if (
      !enabled ||
      !cmd.success ||
      !person ||
      person.issuer !== issuer ||
      (await access(person)) !== "superadmin"
    )
      return null;
    if (cmd.data.action === "disconnect") {
      const token = (await current())?.token;
      await db.query("DELETE FROM switcher_pairs WHERE id IN ('hub','offer')");
      if (token) await send({ action: "disconnect", token });
      return { action: "disconnect" as const };
    }
    const code = random();
    await db.query(
      `INSERT INTO switcher_pairs(id,origin,peer,issuer,proof,expires_at)
       VALUES ('offer',$1,$2,$3,$4,now()+interval '10 minutes')
       ON CONFLICT(id) DO UPDATE SET origin=$1,peer=$2,issuer=$3,proof=$4,expires_at=excluded.expires_at`,
      [...binding, derive("offer", person.subject, code)],
    );
    return { action: "offer" as const, code };
  }
  async function receive(sender: string | undefined, target: string | undefined, input: unknown) {
    const parsed = message.safeParse(input);
    if (!enabled || sender !== hub || target !== origin || !parsed.success) return null;
    const step = parsed.data;
    if (step.action === "connect") {
      const person = step.identity;
      if (person.issuer !== issuer) return null;
      const proof = derive("offer", person.subject, step.code);
      const offer = await db.query(
        "SELECT 1 FROM switcher_pairs WHERE id='offer' AND proof=$1 AND expires_at>now()",
        [proof],
      );
      if (!offer.rowCount || (await access(person)) !== "superadmin") return null;
      // Require a direct confirmation from the registered Hub. A local
      // superadmin with a valid code alone cannot activate this link.
      const confirmation = await send({ ...step, action: "confirm" });
      if (
        !z.strictObject({ ok: z.literal(true) }).safeParse(confirmation).success ||
        (await access(person)) !== "superadmin"
      )
        return null;
      const salt = random();
      // Only a matching, unexpired offer from this exact superadmin can replace a link.
      const linked = await db.query(
        `WITH offer AS (
           DELETE FROM switcher_pairs WHERE id='offer' AND origin=$1 AND peer=$2 AND issuer=$3
           AND proof=$4 AND expires_at>now() RETURNING origin,peer,issuer)
         INSERT INTO switcher_pairs(id,origin,peer,issuer,proof)
         SELECT 'hub',origin,peer,issuer,$5 FROM offer
         ON CONFLICT(id) DO UPDATE SET origin=$1,peer=$2,issuer=$3,proof=$5`,
        [...binding, proof, salt],
      );
      return linked.rowCount ? { app: wireApp, token: derive("token", salt) } : null;
    }
    const saved = await current();
    const token = saved?.token;
    if (!token || !timingSafeEqual(Buffer.from(token), Buffer.from(step.token))) return null;
    if (step.action === "disconnect") {
      await db.query("DELETE FROM switcher_pairs WHERE id='hub' AND proof=$1", [saved.salt]);
      return { ok: true };
    }
    if (step.identity.issuer !== issuer) return { ok: false };
    const allowed = await access(step.identity);
    const groups = allowed ? [] : await expiredSwitchGroups(step.identity);
    if (token !== (await current())?.token) return { ok: false };
    if (!groups.length) return { ok: !!allowed };

    // Hub compares its live directory paths without receiving CRM role names
    // or a person's memberships. An older Hub only accepts { ok: true }.
    const { issuer: provider, subject } = step.identity;
    return {
      keycloakGroupHashes: groups.map((path) =>
        createHmac("sha256", token)
          .update(JSON.stringify(["switcher-group", provider, subject, path]))
          .digest("base64url"),
      ),
    };
  }
  return { list, status, change, receive };
}
