import { expect, it, vi } from "vitest";
import { auth } from "./auth";

it("recovers from a discovery outage on a new sign-in without restarting the app", async () => {
  const issuer = process.env.OIDC_ISSUER;
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response("", { status: 503 }))
    .mockResolvedValueOnce(
      Response.json({
        issuer,
        authorization_endpoint: issuer + "/authorize",
        token_endpoint: issuer + "/token",
        jwks_uri: issuer + "/keys",
        id_token_signing_alg_values_supported: ["RS256"],
      }),
    );
  vi.stubGlobal("fetch", fetch);
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.advanceTimersByTime(11000);
    const offline = auth(true);
    expect((await offline.$context).socialProviders).toHaveLength(0);
    expect(auth(true)).toBe(offline);
    vi.advanceTimersByTime(11000);
    expect(auth()).toBe(offline);
    expect((await auth(true).$context).socialProviders.map((p) => p.id)).toContain("oidc");
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
