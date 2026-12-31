import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_RETENTION } from "@backup/shared/api/schedule";
import { expiredSwitchGroups, switchAccess, switchIdentity } from "../switch-access";
import { runCli } from "../cli/main";
import { config, resetConfigForTests } from "../config";
import { getDb } from "../db/client";
import { accounts, auditLog, sessions, settings, staffRevisions, users } from "../db/schema";
import { createUser, request, resetDatabase, testApp } from "../test/helpers";
import { currentPolicy } from "./policy";
import { resetAuthForTests } from "./auth";

// Run the actual Better Auth callback with a local, signed provider. Its
// answers are deliberately independent of the administrator's contact email.
let issuer: string;
let nonce: string;
let overrides: Record<string, unknown>;
let profile: Record<string, unknown> | null;
let badSignature: boolean;
let nativeStatus: Record<string, unknown> | null;
let lastStatus: Record<string, unknown>;
const email = "admin@example.org";
const subject = "mapped";
const groups = ["/backup-admins"];
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
// The provider's algorithm: RS256 today, ES256 is accepted too, RS384 is not.
let alg: "RS256" | "ES256" | "RS384" = "RS256";
const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
const signingKid = () => (alg === "RS256" ? "fixture" : alg);
const signature = (data: string) =>
  alg === "ES256"
    ? sign("sha256", Buffer.from(data), { key: ec.privateKey, dsaEncoding: "ieee-p1363" })
    : sign(alg === "RS384" ? "sha384" : "sha256", Buffer.from(data), rsa.privateKey);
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
      end_session_endpoint: issuer + "/logout",
      jwks_uri: issuer + "/keys",
      id_token_signing_alg_values_supported: ["RS256", "ES256", "RS384"],
    });
  else if (req.url === "/keys")
    reply({
      keys: [
        { ...rsa.publicKey.export({ format: "jwk" }), kid: "fixture", alg: "RS256" },
        { ...rsa.publicKey.export({ format: "jwk" }), kid: "RS384", alg: "RS384" },
        { ...ec.publicKey.export({ format: "jwk" }), kid: "ES256", alg: "ES256" },
      ],
    });
  else if (req.url === "/userinfo" && profile) reply(profile);
  else if (req.url === "/native/status" && req.method === "POST") {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      lastStatus = JSON.parse(body);
      if (!nativeStatus) res.statusCode = 503;
      reply(nativeStatus);
    });
  } else if (req.url === "/token") {
    const now = Math.floor(Date.now() / 1000);
    const payload = {
      iss: issuer,
      aud: "backup",
      sub: subject,
      nonce,
      iat: now,
      exp: now + 300,
      groups,
      email,
      email_verified: true,
      ...overrides,
    };
    const data = encode({ alg, kid: signingKid(), typ: "JWT" }) + "." + encode(payload);
    const signed = signature(data);
    if (badSignature) signed.fill(0);
    reply({
      access_token: "fixture",
      refresh_token: "fixture-refresh",
      token_type: "Bearer",
      id_token: data + "." + signed.toString("base64url"),
      expires_in: 300,
    });
  } else {
    res.statusCode = 503;
    reply({});
  }
});
const start = () =>
  request("POST", "/api/auth/sign-in/social", {
    headers: { origin: config().APP_URL },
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
  return async (expectedError?: string) => {
    nonce = params.get("nonce")!;
    const callback = await request("GET", path, { headers: { cookie: cookies(result.headers) } });
    if (expectedError) {
      expect(callback.status).toBe(302);
      expect(new URL(callback.headers.get("location")!, config().APP_URL).searchParams.get("error")).toBe(
        expectedError,
      );
    }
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
const policy = () => ({ issuer, clientId: "backup", mode: "local", maxAgeSeconds: 120 });
const groupPolicy = (source = "id_token") => ({ ...policy(), mode: "groups", source });
const initial = () => ({ policy: groupPolicy(), admins: [{ email, subject }] });
function configure(value: string) {
  vi.stubEnv("OIDC_ISSUER", value);
  resetConfigForTests();
  resetAuthForTests();
}

const now = () => Math.floor(Date.now() / 1000);
const nativePlan = () => ({
  policy: { ...policy(), mode: "native", maxAgeSeconds: 900 },
  admins: [{ subject, email, role: "admin" }],
});
function configureNative() {
  vi.stubEnv("IAM_NATIVE", "1");
  vi.stubEnv("ADMIN_GROUPS", "");
  configure(issuer);
  overrides = { sid: "first", auth_time: now(), mg_rev: "grant", mg_protected: true };
  nativeStatus = { active: true, protected: true, sub: subject, revision: "grant", groups };
}
const appOrigin = "https://backup.example.invalid";
const iamOrigin = "https://iam.example.invalid";
const credential = "a".repeat(64);
function configureBundled() {
  vi.stubEnv("APP_URL", appOrigin);
  vi.stubEnv("IAM_BUNDLED", "1");
  vi.stubEnv("IAM_ORIGIN", iamOrigin);
  vi.stubEnv("IAM_ZITADEL_TOKEN", credential);
  configureNative();
}

async function ageCheck(minutes: number) {
  const nativeCheckedAt = new Date(Date.now() - minutes * 60_000);
  await getDb().update(sessions).set({ nativeCheckedAt });
  await getDb().update(users).set({ nativeCheckedAt });
}
function signedLogout(extra: Record<string, unknown>, typ = "logout+jwt") {
  const payload = {
    iss: issuer,
    aud: "backup",
    sub: subject,
    iat: now(),
    exp: now() + 120,
    jti: randomUUID(),
    events: { "http://schemas.openid.net/event/backchannel-logout": {} },
    ...extra,
  };
  const data = encode({ alg, kid: signingKid(), typ }) + "." + encode(payload);
  return data + "." + signature(data).toString("base64url");
}
const notify = (token: string) =>
  testApp().request("/api/auth/backchannel-logout", {
    method: "POST",
    body: new URLSearchParams({ logout_token: token }),
  });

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
    vi.stubEnv("IAM_NATIVE", "0");
    vi.stubEnv("ADMIN_GROUPS", groups[0]);
    vi.stubEnv("SUPERADMIN_GROUPS", "");
    vi.stubEnv("ADMIN_EMAILS", email);
    configure(issuer);
    overrides = {};
    profile = { sub: subject, groups };
    badSignature = false;
    alg = "RS256";
  });
  it("ends the external login with this browser's hint and the registered return address", async () => {
    await apply(initial());
    overrides = { sid: "first" };
    const first = await (await pending())();
    overrides = { sid: "second" };
    const second = await (await pending())();
    const result = await request("POST", "/api/auth/sign-out", { headers: { cookie: first }, body: {} });
    expect(result.status).toBe(200);
    expect(result.headers.has("location")).toBe(false);
    const url = new URL(result.body.url);
    expect(url.origin + url.pathname).toBe(issuer + "/logout");
    expect(result.body.post_logout_redirect_uri).toBe(config().APP_URL + "/");
    const hint = result.body.id_token_hint;
    expect(JSON.parse(Buffer.from(hint.split(".")[1]!, "base64url").toString())).toMatchObject({
      sid: "first",
    });
    expect((await me(first)).status).toBe(401);
    expect((await me(second)).status).toBe(200);
  });

  it("distinguishes an expired callback from a verified subject without access", async () => {
    await apply(initial());
    overrides = { sub: "unassigned" };
    const finish = await pending();
    expect((await me(await finish("access_denied"))).status).toBe(401);
    expect((await me(await finish("state_mismatch"))).status).toBe(401);
  });
  it("only starts native on a fresh installation with explicit reviewed administrator roles", async () => {
    configureNative();
    await staff(["plan"], { ...nativePlan(), admins: [{ email, subject }] }, 1);
    await staff(["plan"], { ...nativePlan(), policy: { ...nativePlan().policy, maxAgeSeconds: 901 } }, 2);
    await staff(["plan"], { ...nativePlan(), policy: policy() }, 1);
    await createUser();
    await staff(["plan"], nativePlan(), 1);
  });
  it("pins the bundled authority at review and refuses changes to a populated installation", async ({
    onTestFinished,
  }) => {
    const local = issuer;
    onTestFinished(() => {
      issuer = local;
      vi.unstubAllEnvs();
    });
    issuer = "https://login.example.invalid";
    configureBundled();
    const db = getDb();
    const input = { ...nativePlan(), admins: [{ email, subject: "123", role: "superadmin" }] };
    await staff(["plan"], nativePlan(), 1);
    await db.insert(settings).values({ key: "target", value: {} });
    await staff(["plan"], input, 1);
    await db.delete(settings);
    await db.insert(settings).values({ key: "upkeep_schedule", value: {} });
    const { review } = await staff(["plan"], input);
    vi.stubEnv("IAM_ORIGIN", "https://other.example.invalid");
    configure(issuer);
    await staff(["apply", "--review", review], input, 1);
    configureBundled();
    await apply(input);
    const [active] = await db.select().from(staffRevisions);
    expect(active?.policy.bundled).toEqual({ origin: iamOrigin, appOrigin });
    expect(JSON.stringify(active?.policy)).not.toContain(credential);
    const [person] = await db.select().from(users);
    const next = { ...input, admins: [{ userId: person!.id, subject: "123", role: "superadmin" }] };
    await staff(["plan"], next);
    for (const change of [
      { IAM_ORIGIN: "https://other.example.invalid" },
      { APP_URL: "https://other.example.invalid" },
      { IAM_BUNDLED: "0", IAM_ZITADEL_TOKEN: "", IAM_ORIGIN: "" },
    ]) {
      configureBundled();
      for (const [key, value] of Object.entries(change)) vi.stubEnv(key, value);
      configure(issuer);
      expect(await currentPolicy(db)).toBeNull();
      await staff(["plan"], next, 1);
    }
    await resetDatabase();
    configureBundled();
    await createUser();
    await staff(["plan"], input, 1);
  });

  it("accepts only a verified bundled browser and checks IAM on revalidation", async ({ onTestFinished }) => {
    const local = issuer;
    const send = globalThis.fetch;
    onTestFinished(() => {
      issuer = local;
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    });
    issuer = "https://login.example.invalid";
    configureBundled();
    const sub = "123",
      sid = "456";
    const auth_time = now() - 60;
    const valid = { sub, sid, auth_time };
    const approved = {
      issuer,
      sub,
      client_id: "backup",
      revision: "123:2",
      groups: [],
      protected: true,
      active: true,
    };
    let status: unknown = approved;
    const checks: unknown[] = [];
    // Only the transport is local. Better Auth still verifies the issuer,
    // PKCE flow, nonce and signed ID token before calling IAM.
    const transport: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.origin === issuer) {
        return send(local + url.pathname, {
          method: req.method,
          headers: req.headers,
          body: req.method === "POST" ? await req.text() : undefined,
        });
      }
      expect(req.url).toBe(iamOrigin + "/api/v1/bundled/status");
      expect(req.method).toBe("POST");
      expect(req.headers.get("authorization")).toBe("Bearer " + credential);
      expect(req.redirect).toBe("error");
      checks.push(await req.json());
      return status ? Response.json(status) : new Response(null, { status: 503 });
    };
    vi.stubGlobal("fetch", transport);
    await apply({ ...nativePlan(), admins: [{ email, subject: sub, role: "superadmin" }] });
    for (const extra of [
      { sid: undefined },
      { sid: "wrong" },
      { auth_time: now() - 43_201 },
      { iat: auth_time - 1 },
    ]) {
      overrides = { ...valid, ...extra };
      expect((await login()).status).toBe(401);
    }
    overrides = valid;
    badSignature = true;
    expect((await login()).status).toBe(401);
    expect(checks).toHaveLength(0);
    badSignature = false;
    for (const invalid of [
      { issuer: iamOrigin },
      { sub: "234" },
      { client_id: "other" },
      { protected: false },
      { active: false },
      { revision: "bad" },
      { groups: undefined },
    ]) {
      status = { ...approved, ...invalid };
      expect((await login()).status).toBe(401);
    }
    status = null;
    expect((await login()).status).toBe(401);
    status = approved;
    const cookie = await (await pending())();
    expect((await me(cookie)).body).toMatchObject({ isSuperadmin: true });
    const [session] = await getDb().select().from(sessions);
    expect(session?.expiresAt.getTime()).toBe((auth_time + 43_200) * 1000);
    expect(checks.at(-1)).toEqual({ issuer, client_id: "backup", sub, sid });
    await ageCheck(14);
    status = null;
    expect((await me(cookie)).status).toBe(200);
    await ageCheck(15);
    expect((await me(cookie)).status).toBe(401);
    expect(checks.at(-1)).toEqual({ issuer, client_id: "backup", sub, sid });
    status = { ...approved, revision: "123:3" };
    expect((await me(cookie)).status).toBe(401);
    expect(await getDb().$count(sessions)).toBe(0);
    status = approved;
    const next = await (await pending())();
    for (const change of [
      { sid: undefined },
      { sid: "bad" },
      { sub: "bad" },
      { exp: undefined },
      { iat: now() - 400 },
      { aud: "other" },
      { iss: iamOrigin },
      { nonce: "unexpected" },
      { events: {} },
    ])
      expect((await notify(signedLogout({ sub, sid, ...change }, "JWT"))).status).toBe(400);
    expect((await notify(signedLogout({ sub, sid }, "at+jwt"))).status).toBe(400);
    expect((await notify(signedLogout({ sub, sid: "789" }, "JWT"))).status).toBe(200);
    expect((await me(next)).status).toBe(200);
    expect((await notify(signedLogout({ sub, sid }, "JWT"))).status).toBe(200);
    expect((await me(next)).status).toBe(401);
  });

  it("permits small clock differences without extending freshness or the session", async () => {
    configureNative();
    await apply(nativePlan());
    overrides.auth_time = now() + 60;
    expect((await login()).status).toBe(401);
    overrides.auth_time = now() + 10;
    expect((await login()).status).toBe(200);
    const [session] = await getDb().select().from(sessions);
    expect(session!.authenticatedAt!.getTime()).toBeLessThanOrEqual(Date.now());
    expect(session!.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 43_200_000);
  });

  it("signs in and out when IAM signs with another accepted algorithm, and refuses others", async () => {
    configureNative();
    await apply(nativePlan());
    alg = "ES256";
    const cookie = await (await pending())();
    expect((await me(cookie)).status).toBe(200);
    alg = "RS384";
    expect((await login()).status).toBe(401);
    expect((await notify(signedLogout({ sid: "first" }))).status).toBe(400);
    alg = "ES256";
    expect((await notify(signedLogout({ sid: "first" }))).status).toBe(200);
    expect((await me(cookie)).status).toBe(401);
  });

  it("requires the assigned subject, protected recovery, current IAM status and a signed authentication time", async () => {
    configureNative();
    await apply(nativePlan());
    const valid = overrides;
    for (const claims of [
      { sid: undefined },
      { mg_protected: false },
      { mg_rev: undefined },
      { auth_time: now() - 43_201 },
      { auth_time: now() + 120 },
      { mg_rev: "other" },
      { groups: [] },
      { sub: "another" },
    ]) {
      overrides = { ...valid, ...claims };
      expect((await login()).status, JSON.stringify(claims)).toBe(401);
    }
    const auth_time = now() - 1_000;
    overrides = { ...valid, auth_time };
    const active = nativeStatus;
    nativeStatus = { ...active, protected: false };
    expect((await me(await (await pending())("access_denied"))).status).toBe(401);
    nativeStatus = null;
    expect((await me(await (await pending())("unavailable"))).status).toBe(401);
    nativeStatus = active;
    expect((await login()).body).toMatchObject({ isAdmin: true, isSuperadmin: false });
    expect(lastStatus).toEqual({
      client_id: "backup",
      client_secret: process.env.OIDC_CLIENT_SECRET,
      sub: subject,
      sid: "first",
    });
    const [session] = await getDb().select().from(sessions);
    expect(session?.expiresAt.getTime()).toBe((auth_time + 43_200) * 1000);
    expect(session?.nativeLogoutHint).toBeTruthy();
    expect(session?.nativeLogoutHint).not.toContain("eyJhbGci");
  });
  it("refreshes silently, bounds outages and invalidates browser and switcher rights together", async () => {
    configureNative();
    await apply(nativePlan());
    const person = { issuer, subject };
    expect(await switchAccess(person)).toBeNull();
    const cookie = await (await pending())();
    expect((await me(cookie)).status).toBe(200);
    expect(await switchAccess(person)).toBe("user");
    const active = nativeStatus;
    nativeStatus = null;
    await ageCheck(14);
    expect((await me(cookie)).status).toBe(200);
    expect(await switchAccess(person)).toBe("user");
    await ageCheck(15);
    expect((await me(cookie)).status).toBe(401);
    expect(await switchAccess(person)).toBeNull();
    expect(lastStatus).not.toHaveProperty("sid");
    nativeStatus = active;
    expect((await me(cookie)).status).toBe(200);
    expect(lastStatus.sid).toBe("first");
    await ageCheck(6);
    nativeStatus = { ...active, groups: [] };
    expect((await me(cookie)).status).toBe(401);
    expect(await switchAccess(person)).toBeNull();
    expect(await getDb().$count(sessions)).toBe(0);
  });
  it("requires a fresh passkey for changes and downloads without ending read access", async () => {
    configureNative();
    overrides.auth_time = now() - 301;
    await apply({ ...nativePlan(), admins: [{ subject, email, role: "superadmin" }] });
    const cookie = await (await pending())();
    expect((await me(cookie)).status).toBe(200);
    const source = "/sources/" + randomUUID();
    const write = await request("POST", "/api/v1" + source + "/run", { headers: { cookie }, body: {} });
    expect(write.status).toBe(403);
    expect(write.body.error.code).toBe("verification_required");
    const download = await request("GET", "/api/v1" + source + "/snapshots/test/download", {
      headers: { cookie },
    });
    expect(download.headers.get("location")).toBe("/sign-in?verify=1&redirect=" + encodeURIComponent(source));
    const kit = await request("GET", "/api/v1/target/recovery-kit", { headers: { cookie } });
    expect(kit.headers.get("location")).toBe(
      "/sign-in?verify=1&redirect=" + encodeURIComponent("/settings/target"),
    );
    const verify = await request("POST", "/api/auth/sign-in/social", {
      headers: { cookie },
      body: {
        provider: "oidc",
        callbackURL: "/settings/target",
        disableRedirect: true,
        additionalParams: { prompt: "login", max_age: "0" },
      },
    });
    expect(verify.status).toBe(200);
    const params = new URL(verify.body.url).searchParams;
    expect(params.get("prompt")).toBe("login");
    expect(params.get("max_age")).toBe("0");
    expect(params.get("scope")?.split(" ").sort()).toEqual(["email", "groups", "openid", "profile"]);
  });
  it("keeps backup agents working after an administrator loses IAM access", async () => {
    configureNative();
    await apply({ ...nativePlan(), admins: [{ email, subject, role: "superadmin" }] });
    const cookie = await (await pending())();
    const created = await request("POST", "/api/v1/sources", {
      headers: { cookie },
      body: {
        kind: "app",
        name: "Handbook",
        schedule: { type: "daily", time: "02:00" },
        retention: DEFAULT_RETENTION,
      },
    });
    expect(created.status).toBe(201);
    nativeStatus = null;
    expect((await notify(signedLogout({}))).status).toBe(200);
    expect((await me(cookie)).status).toBe(401);
    const token = created.body.token;
    expect((await request("GET", "/api/v1/me", { token })).status).toBe(401);
    const poll = await request("POST", "/api/agent/v1/poll", {
      token,
      body: { agent: { version: "0.1.0" }, app: { name: "handbook" }, database: true, volumes: [] },
    });
    expect(poll.status).toBe(200);
  });
  it("isolates an inactive browser and revokes remaining access when the IAM revision changes", async () => {
    configureNative();
    await apply(nativePlan());
    const first = await (await pending())();
    overrides.sid = "second";
    const second = await (await pending())();
    await ageCheck(6);
    const active = nativeStatus;
    nativeStatus = { active: false };
    expect((await me(first)).status).toBe(401);
    nativeStatus = active;
    expect((await me(second)).status).toBe(200);
    expect((await me(first)).status).toBe(401);
    await ageCheck(6);
    nativeStatus = { ...active, revision: "other" };
    expect(await switchAccess({ issuer, subject })).toBeNull();
    expect((await me(second)).status).toBe(401);
    expect(await getDb().$count(sessions)).toBe(0);
  });
  it("returns only the current browser's logout form, clears its session and keeps other devices", async () => {
    configureNative();
    await apply(nativePlan());
    const first = await (await pending())();
    overrides.sid = "second";
    const second = await (await pending())();
    const rejected = await request("POST", "/api/auth/sign-out", {
      body: {},
      headers: { cookie: first, origin: "https://other.example.org" },
    });
    expect(rejected.status).toBe(403);
    const result = await request("POST", "/api/auth/sign-out", { body: {}, headers: { cookie: first } });
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toContain("no-store");
    expect(result.headers.getSetCookie().length).toBeGreaterThan(0);
    expect(result.body).toMatchObject({
      url: issuer + "/logout",
      post_logout_redirect_uri: "http://localhost:3000/sign-in",
    });
    expect(
      JSON.parse(Buffer.from(result.body.id_token_hint.split(".")[1], "base64url").toString()),
    ).toMatchObject({ sid: "first" });
    expect((await me(first)).status).toBe(401);
    expect((await me(second)).status).toBe(200);
  });
  it("validates signed logout, distinguishes a browser from revocation and ignores replay", async () => {
    configureNative();
    await apply(nativePlan());
    const first = await (await pending())();
    overrides.sid = "second";
    const second = await (await pending())();
    for (const invalid of [
      signedLogout({ nonce: "bad" }),
      signedLogout({ iat: now() - 300 }),
      signedLogout({ aud: "other" }),
      signedLogout({ iss: issuer + "/other" }),
      signedLogout({ events: {} }),
      signedLogout({ jti: undefined }),
      signedLogout({ exp: now() - 60 }),
      signedLogout({}, "JWT"),
      signedLogout({}) + "x",
    ])
      expect((await notify(invalid)).status).toBe(400);
    expect((await me(first)).status).toBe(200);
    expect((await notify(signedLogout({ sid: "first" }))).status).toBe(200);
    expect((await me(first)).status).toBe(401);
    expect((await me(second)).status).toBe(200);
    // Even a delayed successful response from IAM cannot restore the ended browser.
    overrides.sid = "first";
    expect((await login()).status).toBe(401);
    overrides.sid = "third";
    const revocation = signedLogout({});
    expect((await notify(revocation)).status).toBe(200);
    expect((await me(second)).status).toBe(401);
    expect(await switchAccess({ issuer, subject })).toBeNull();
    const third = await (await pending())();
    expect((await notify(revocation)).status).toBe(200);
    expect((await me(third)).status).toBe(200);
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
    expect(await expiredSwitchGroups(identity)).toEqual(["/backup-admins", "/backup-superadmins"]);
    expect(await expiredSwitchGroups({ ...identity, issuer: issuer + "/other" })).toEqual([]);
    overrides = { groups: [] };
    expect((await login()).status).toBe(401);
    expect(await switchAccess(identity)).toBeNull();
    expect(await expiredSwitchGroups(identity)).toEqual([]);
  });
  it("enforces signed token, issuer, audience, party, nonce, issue time and expiry", async () => {
    await apply(initial());
    const now = Math.floor(Date.now() / 1000);
    for (const claims of [
      { iss: issuer + "/other" },
      { aud: "other" },
      { aud: ["backup", "other"] },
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
