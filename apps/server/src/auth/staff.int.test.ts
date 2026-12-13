import { generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { switchAccess, switchIdentity } from "../switch-access";
import { runCli } from "../cli/main";
import { resetConfigForTests } from "../config";
import { getDb } from "../db/client";
import { accounts, auditLog, sessions, users } from "../db/schema";
import { createUser, request, resetDatabase } from "../test/helpers";
import { resetAuthForTests } from "./auth";

// Run the actual Better Auth callback with a local, signed provider. Its
// answers are deliberately independent of the administrator's contact email.
let issuer: string;
let nonce: string;
let overrides: Record<string, unknown>;
let profile: Record<string, unknown> | null;
let badSignature: boolean;
const email = "admin@example.org";
const subject = "mapped";
const groups = ["/backup-admins"];
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const server = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  const reply = (value: unknown) => res.end(JSON.stringify(value));
  if (req.url === "/.well-known/openid-configuration")
    reply({
      issuer,
      authorization_endpoint: issuer + "/authorize",
      token_endpoint: issuer + "/token",
      userinfo_endpoint: issuer + "/userinfo",
      jwks_uri: issuer + "/keys",
      id_token_signing_alg_values_supported: ["RS256"],
    });
  else if (req.url === "/keys")
    reply({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "fixture", alg: "RS256" }] });
  else if (req.url === "/userinfo" && profile) reply(profile);
  else if (req.url === "/token") {
    const now = Math.floor(Date.now() / 1000);
    const payload = {
      iss: issuer,
      aud: "backups",
      sub: subject,
      nonce,
      iat: now,
      exp: now + 300,
      groups,
      email,
      email_verified: true,
      ...overrides,
    };
    const data = encode({ alg: "RS256", kid: "fixture", typ: "JWT" }) + "." + encode(payload);
    const signature = sign("RSA-SHA256", Buffer.from(data), privateKey);
    if (badSignature) signature.fill(0);
    reply({
      access_token: "fixture",
      refresh_token: "fixture-refresh",
      token_type: "Bearer",
      id_token: data + "." + signature.toString("base64url"),
      expires_in: 300,
    });
  } else {
    res.statusCode = 503;
    reply({});
  }
});
const start = () =>
  request("POST", "/api/auth/sign-in/social", {
    body: { provider: "oidc", callbackURL: "/", errorCallbackURL: "/sign-in", disableRedirect: true },
  });
const cookies = (headers: Headers) =>
  headers
    .getSetCookie()
    .map((item) => item.split(";")[0])
    .join("; ");
const me = (cookie: string) => request("GET", "/api/v1/me", { headers: { cookie } });
async function pending() {
  const result = await start();
  expect(result.status).toBe(200);
  const url = new URL(result.body.url);
  const params = url.searchParams;
  expect(params.get("code_challenge_method")).toBe("S256");
  expect(params.get("nonce")).toBeTruthy();
  const path =
    "/api/auth/callback/oidc?" + new URLSearchParams({ state: params.get("state")!, code: "fixture" });
  return async () => {
    nonce = params.get("nonce")!;
    const callback = await request("GET", path, { headers: { cookie: cookies(result.headers) } });
    return cookies(callback.headers);
  };
}
const login = async () => me(await (await pending())());
async function staff(args: string[], input?: unknown, status = 0) {
  let out = "",
    error = "";
  const code = await runCli(["staff", ...args], {
    readStdin: async () => JSON.stringify(input),
    out: (value) => void (out += value),
    err: (value) => void (error += value),
    stdoutIsTerminal: false,
  });
  expect(code, error).toBe(status);
  return (out ? JSON.parse(out) : {}) as { review: string; revision: string };
}
async function apply(input: unknown) {
  const { review } = await staff(["plan"], input);
  return staff(["apply", "--review", review], input);
}
const policy = () => ({ issuer, clientId: "backups", mode: "local", maxAgeSeconds: 120 });
const groupPolicy = (source = "id_token") => ({ ...policy(), mode: "groups", source });
const initial = () => ({ policy: groupPolicy(), admins: [{ email, subject }] });
function configure(value: string) {
  vi.stubEnv("OIDC_ISSUER", value);
  resetConfigForTests();
  resetAuthForTests();
}

describe("staff sign-in and provider migration", () => {
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    issuer = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  });
  afterAll(() => {
    server.close();
    vi.unstubAllEnvs();
    resetConfigForTests();
    resetAuthForTests();
  });
  beforeEach(async () => {
    await resetDatabase();
    vi.stubEnv("ADMIN_GROUPS", groups[0]);
    vi.stubEnv("SUPERADMIN_GROUPS", "");
    vi.stubEnv("ADMIN_EMAILS", email);
    configure(issuer);
    overrides = {};
    profile = { sub: subject, groups };
    badSignature = false;
  });
  it("starts locked, never provisions on login, and ignores a recycled email even for a group admin", async () => {
    expect((await start()).status).toBe(403);
    const input = initial();
    const { review } = await staff(["plan"], input);
    expect(await getDb().$count(users)).toBe(0);
    await staff(["apply", "--review", review], { ...input, admins: [{ email, subject: "different" }] }, 1);
    await apply(input);
    overrides = { sub: "another" };
    expect((await login()).status).toBe(401);
    expect(await getDb().$count(users)).toBe(1);
    overrides = { email: "changed@example.org", email_verified: false };
    expect((await login()).body.email).toBe(email);
    const [account] = await getDb().select().from(accounts);
    expect(account).toMatchObject({ idToken: null, accessToken: null, refreshToken: null });
    expect(
      (
        await request("POST", "/api/auth/sign-in/social", {
          body: { provider: "oidc", idToken: { token: "fixture" } },
        })
      ).status,
    ).toBe(400);
  });
  it("keeps local admins at their role and refuses rollback to a revoked superadmin grant", async () => {
    const identity = { issuer, subject };
    const normal = await createUser({ email });
    const mapping = { policy: policy(), admins: [{ userId: normal.id, subject }] };
    await apply(mapping);
    expect(await switchIdentity(normal.id)).toEqual(identity);
    expect(await switchAccess(identity)).toBe("user");
    expect(await switchAccess({ ...identity, issuer: issuer + "/other" })).toBeNull();
    expect((await login()).body).toMatchObject({ isAdmin: true, isSuperadmin: false });
    await apply({ ...mapping, admins: [{ userId: normal.id, subject, role: "superadmin" }] });
    expect(await switchAccess(identity)).toBe("superadmin");
    const cookie = await (await pending())();
    expect((await me(cookie)).body).toMatchObject({ isAdmin: true, isSuperadmin: true });
    const { revision } = await apply(mapping);
    expect((await me(cookie)).status).toBe(401);
    await staff(["rollback", "--revision", revision], undefined, 1);
    expect(await switchAccess(identity)).toBe("user");
    await apply({ policy: policy(), admins: [], unassigned: [normal.id] });
    expect(await switchIdentity(normal.id)).toBeNull();
    expect(await switchAccess(identity)).toBeNull();
  });
  it("requires a fresh superadmin group and drops earlier sessions on demotion", async () => {
    const identity = { issuer, subject };
    vi.stubEnv("SUPERADMIN_GROUPS", "/backup-superadmins");
    configure(issuer);
    await staff(["plan"], { ...initial(), admins: [{ email, subject, role: "superadmin" }] }, 1);
    await apply(initial());
    expect(await switchAccess(identity)).toBeNull();
    overrides = { groups: [...groups, "/backup-superadmins"] };
    const cookie = await (await pending())();
    expect((await me(cookie)).body.isSuperadmin).toBe(true);
    expect(await switchAccess(identity)).toBe("superadmin");
    overrides = {};
    expect((await login()).body.isSuperadmin).toBe(false);
    expect((await me(cookie)).status).toBe(401);
    await getDb().delete(sessions);
    expect(await switchAccess(identity)).toBe("user");
    await getDb()
      .update(users)
      .set({ directoryExpiresAt: new Date(1) });
    expect(await switchAccess(identity)).toBeNull();
    overrides = { groups: [] };
    expect((await login()).status).toBe(401);
    expect(await switchAccess(identity)).toBeNull();
  });
  it("enforces signed token, issuer, audience, party, nonce, issue time and expiry", async () => {
    await apply(initial());
    const now = Math.floor(Date.now() / 1000);
    for (const claims of [
      { iss: issuer + "/other" },
      { aud: "other" },
      { aud: ["backups", "other"] },
      { azp: "other" },
      { nonce: "other" },
      { iat: now - 121 },
      { iat: now + 600 },
      { exp: now - 1 },
    ]) {
      overrides = claims;
      expect((await login()).status, JSON.stringify(claims)).toBe(401);
    }
    overrides = {};
    badSignature = true;
    expect((await login()).status).toBe(401);
    expect(await getDb().$count(sessions)).toBe(0);
  });
  it("uses only the selected directory source, revokes sessions on removal and requires fresh sign-in", async () => {
    await apply({ ...initial(), policy: groupPolicy("userinfo") });
    const iat = Math.floor(Date.now() / 1000) - 30;
    overrides = { iat, groups: [] };
    const first = await (await pending())();
    expect((await me(first)).status).toBe(200);
    const [session] = await getDb().select().from(sessions);
    expect(session?.expiresAt.getTime()).toBe((iat + 120) * 1000);
    overrides = {};
    for (const value of [
      null,
      { sub: "another", groups },
      { sub: subject, groups: [...groups, 4] },
      { sub: subject, groups: [] },
    ]) {
      profile = value;
      expect((await login()).status).toBe(401);
      expect((await me(first)).status).toBe(401);
    }
    profile = { sub: subject, groups };
    const cookie = await (await pending())();
    expect((await me(cookie)).status).toBe(200);
    vi.stubEnv("ADMIN_GROUPS", "");
    configure(issuer);
    expect((await me(cookie)).status).toBe(401);
    expect((await start()).status).toBe(403);
  });
  it("accepts local administrators only by explicit assignment and honors offboarding through rollback", async () => {
    const admin = await createUser({ email });
    const other = await createUser({ isAdmin: false });
    const original = { policy: policy(), admins: [{ userId: admin.id, subject }] };
    await staff(
      ["plan"],
      { ...original, admins: [...original.admins, { userId: other.id, subject: "other" }] },
      1,
    );
    await apply(original);
    overrides = { groups: [] };
    const first = await (await pending())();
    expect((await me(first)).body.id).toBe(admin.id);
    const retained = { userId: other.id, subject: "other", enable: true };
    await apply({ ...original, admins: [...original.admins, retained] });
    const { revision } = await apply({ policy: policy(), admins: [retained], unassigned: [admin.id] });
    expect((await me(first)).status).toBe(401);
    expect((await login()).status).toBe(401);
    await staff(["rollback", "--revision", revision]);
    expect((await login()).status).toBe(401);
    overrides = { sub: "other", groups: [] };
    expect((await login()).body.id).toBe(other.id);
    await apply({ policy: policy(), admins: [], unassigned: [other.id] });
    expect((await login()).status).toBe(401);
  });
  it("preserves user IDs and audit ownership on replacement, invalidates old callbacks and restores the former issuer", async () => {
    const admin = await createUser({ email });
    await getDb().insert(auditLog).values({
      actorId: admin.id,
      actorEmail: email,
      action: "existing",
      entityType: "user",
      summary: "Existing entry",
    });
    const old = { policy: policy(), admins: [{ userId: admin.id, subject }] };
    await apply(old);
    const stale = await pending();
    const cookie = await (await pending())();
    const destination = issuer + "/next";
    configure(destination);
    expect((await me(cookie)).status).toBe(401);
    const { revision } = await apply({
      policy: { ...policy(), issuer: destination },
      admins: [{ userId: admin.id, subject: "next" }],
    });
    expect(await getDb().$count(sessions)).toBe(0);
    await staff(["rollback", "--revision", revision], undefined, 1);
    configure(issuer);
    await staff(["rollback", "--revision", revision]);
    expect((await me(await stale())).status).toBe(401);
    expect((await login()).body.id).toBe(admin.id);
    expect(await getDb().$count(auditLog, eq(auditLog.actorId, admin.id))).toBe(1);
    expect(await getDb().$count(auditLog, eq(auditLog.action, "staff.rollback"))).toBe(1);
  });
  it("rejects collisions and stale reviews while allowing verified distinct issuers to use the same subject", async () => {
    const a = await createUser({ email });
    const b = await createUser();
    await getDb().insert(accounts).values({ providerId: "oidc", userId: a.id, accountId: subject });
    const plan = {
      policy: policy(),
      admins: [
        { userId: a.id, subject: "new" },
        { userId: b.id, subject },
      ],
    };
    await staff(["plan"], plan, 1);
    await staff(["plan"], { ...plan, legacyIssuer: issuer }, 1);
    const legacyIssuer = issuer + "/old";
    const first = { ...plan, legacyIssuer };
    const { review } = await staff(["plan"], first);
    await getDb().update(users).set({ email: "updated@example.org" }).where(eq(users.id, b.id));
    await staff(["apply", "--review", review], first, 1);
    await apply(first);
    expect((await login()).body.id).toBe(b.id);
    await staff(["plan"], first, 1);
    configure(legacyIssuer);
    await staff(["plan"], { ...plan, policy: { ...plan.policy, issuer: legacyIssuer } }, 1);
  });
});
