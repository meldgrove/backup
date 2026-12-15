import { drizzle } from "drizzle-orm/node-postgres";
import { generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetConfigForTests } from "../config";
import * as schema from "../db/schema";
import { nativeProof, recheckNative } from "./native";
import { configured } from "./policy";

const issuer = "https://login.localhost";
const pilot = "https://iam.localhost";
const clientId = "backup";
const sub = "approved";
const credential = "a".repeat(64);
const claims = {
  iss: issuer,
  sub,
  aud: clientId,
  sid: "first",
  auth_time: Math.floor(Date.now() / 1000) - 60,
};
const { privateKey } = await generateKeyPair("RS256");
const token = await new SignJWT(claims).setProtectedHeader({ alg: "RS256" }).sign(privateKey);
const access = {
  active: true,
  issuer,
  client_id: clientId,
  sub,
  revision: "1",
  groups: ["operators"],
  protected: true,
};

beforeEach(() => {
  vi.stubEnv("APP_URL", "https://backup.localhost");
  vi.stubEnv("OIDC_ISSUER", issuer);
  vi.stubEnv("OIDC_CLIENT_ID", clientId);
  vi.stubEnv("IAM_NATIVE", "1");
  vi.stubEnv("IAM_ZITADEL_TOKEN", credential);
  vi.stubEnv("IAM_ORIGIN", pilot);
  resetConfigForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetConfigForTests();
});

it("requires a staff policy reviewed with this pilot origin", () => {
  const policy = { issuer, clientId, mode: "native" as const, maxAgeSeconds: 900, directory: null };
  expect(configured(policy)).toBe(false);
  expect(configured({ ...policy, pilot })).toBe(true);
  vi.stubEnv("IAM_ZITADEL_TOKEN", "");
  vi.stubEnv("IAM_ORIGIN", "");
  resetConfigForTests();
  expect(configured({ ...policy, pilot })).toBe(false);
  expect(configured(policy)).toBe(true);
});

it("checks IAM without sending an OIDC secret or relying on provider groups", async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(access));
  vi.stubGlobal("fetch", send);
  const proof = await nativeProof(token, claims, sub);
  expect(proof?.oidcSid).toBe(claims.sid);
  expect(proof?.expiresAt.getTime()).toBe((claims.auth_time + 43_200) * 1000);
  const [url, options] = send.mock.calls[0]!;
  expect(url).toBe(pilot + "/pilot/status");
  expect(options).toMatchObject({
    method: "POST",
    headers: { authorization: "Bearer " + credential },
    redirect: "error",
    cache: "no-store",
  });
  expect(JSON.parse(String(options?.body))).toEqual({ issuer, client_id: clientId, sub, sid: claims.sid });
  send.mockResolvedValueOnce(Response.json({ ...access, revision: "2" }));
  const changed = await nativeProof(token, claims, sub);
  expect(changed?.nativeRights).toBeTruthy();
  expect(changed?.nativeRights).not.toEqual(proof?.nativeRights);
});

it("denies missing, malformed, unprotected and mismatched IAM decisions", async () => {
  const send = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", send);
  for (const response of [
    new Response(null, { status: 503 }),
    new Response("invalid"),
    Response.json({ active: false }),
    ...[
      { protected: false },
      { protected: undefined },
      { issuer: "https://other.localhost" },
      { client_id: "another" },
      { sub: "other" },
      { revision: "" },
      { groups: [1] },
    ].map((change) => Response.json({ ...access, ...change })),
  ]) {
    send.mockResolvedValueOnce(response);
    expect(await nativeProof(token, claims, sub)).toBeNull();
  }
});

it("rechecks switcher access with IAM and expires the last decision during an outage", async () => {
  const policy = { issuer, clientId, pilot, mode: "native" as const, maxAgeSeconds: 900, directory: null };
  const db = drizzle.mock({ schema });
  const send = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", send);
  const check = (minutes: number) =>
    recheckNative(
      db,
      { id: "current", policy },
      "user",
      sub,
      "previous",
      new Date(Date.now() - minutes * 60_000),
    );
  expect(await check(14)).toBe(true);
  expect(await check(15)).toBe(false);
  expect(send).toHaveBeenCalledTimes(2);
  const [url, options] = send.mock.calls[0]!;
  expect(url).toBe(pilot + "/pilot/status");
  expect(JSON.parse(String(options?.body))).toEqual({ issuer, client_id: clientId, sub });
});
