import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getPool } from "../../db/client";
import { resetDatabase } from "../../test/helpers";
import { switcher } from "./service";

const config = {
  app: "backups",
  hub: "https://hub.example.invalid",
  origin: "https://backups.example.invalid",
  issuer: "https://login.example.invalid",
  key: randomBytes(32).toString("base64url"),
};
const admin = { issuer: config.issuer, subject: "owner" };
const db = getPool();
const allowed = vi.fn(async (person: typeof admin) =>
  person.subject === "member" ? ("user" as const) : ("superadmin" as const),
);
const links = switcher(db, config, allowed);
const receive = (body: unknown) => links.receive(config.hub, config.origin, body);
beforeEach(async () => {
  await resetDatabase();
  await db.query("delete from switcher_pairs");
});
afterEach(() => {
  vi.unstubAllGlobals();
});
it("binds a one-time offer to the same current superadmin, issuer and installation", async () => {
  const member = { ...admin, subject: "member" };
  expect(await links.change(member, { action: "offer" })).toBeNull();
  const offer = await links.change(admin, { action: "offer" });
  const connect = {
    action: "connect",
    until: Date.now() + 60000,
    proof: randomBytes(32).toString("base64url"),
    identity: admin,
    code: offer?.code,
  };
  expect(await receive({ ...connect, identity: { ...admin, subject: "another-superadmin" } })).toBeNull();
  expect(
    await receive({ ...connect, identity: { ...admin, issuer: "https://other.example.invalid" } }),
  ).toBeNull();
  expect(await links.receive(config.origin, config.hub, connect)).toBeNull();
  allowed.mockResolvedValueOnce("user");
  expect(await receive(connect)).toBeNull();
  const confirm = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ ok: false }))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal("fetch", confirm);
  expect(await receive(connect)).toBeNull();
  const linked = await receive(connect);
  expect(confirm).toHaveBeenCalledTimes(2);
  if (!linked?.token) throw new Error("Missing pairing");
  expect(await receive(connect)).toBeNull();
  expect(JSON.stringify((await db.query("select * from switcher_pairs")).rows)).not.toContain(linked.token);
  expect(await receive({ action: "check", token: linked.token, identity: member })).toEqual({ ok: true });
  const apps = [{ id: "hub", name: "Meldgrove Hub", origin: config.hub }];
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ applications: apps }))
    .mockRejectedValue(new Error("offline"));
  vi.stubGlobal("fetch", fetch);
  expect(await links.list(member)).toEqual(apps);
  expect(await links.list(member)).toEqual([]);
  expect(await links.change(member, { action: "disconnect" })).toBeNull();
  expect(await links.change(admin, { action: "disconnect" })).toEqual({ action: "disconnect" });
  expect(await receive({ action: "check", token: linked.token, identity: member })).toBeNull();
});
it("refuses expired codes and invalidates outstanding offers on removal", async () => {
  const cmd = { action: "offer" };
  const code = (await links.change(admin, cmd))?.code;
  await db.query("update switcher_pairs set expires_at=now()-interval '1 minute'");
  expect(
    await receive({
      action: "connect",
      until: Date.now() + 60000,
      proof: randomBytes(32).toString("base64url"),
      identity: admin,
      code,
    }),
  ).toBeNull();
  const second = (await links.change(admin, cmd))?.code;
  await links.change(admin, { action: "disconnect" });
  expect(
    await receive({
      action: "connect",
      until: Date.now() + 60000,
      proof: randomBytes(32).toString("base64url"),
      identity: admin,
      code: second,
    }),
  ).toBeNull();
});
