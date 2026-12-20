import { describe, expect, it } from "vitest";
import { healthUrlSchema } from "@backup/shared/api/monitoring";
import { publicAddress, validDiscovery } from "./availability";

describe("public availability checks", () => {
  it("only accepts public HTTPS names without credentials or URL parameters", () => {
    expect(healthUrlSchema.safeParse("https://login.example.org/health").success).toBe(true);
    for (const value of [
      "http://app.example.org",
      "https://127.0.0.1",
      "https://[::1]",
      "https://app.example.org:8443",
      "https://user:pw@app.example.org",
      "https://app.example.org/?token=test",
      "https://app.example.org/#secret",
      "https://localhost",
    ]) {
      expect(healthUrlSchema.safeParse(value).success, value).toBe(false);
    }
  });

  it("filters addresses after DNS resolution, including mapped and local IPv6", () => {
    for (const address of [
      "127.0.0.1",
      "169.254.169.254",
      "10.2.3.4",
      "172.16.0.1",
      "192.168.10.11",
      "100.64.10.1",
      "::1",
      "2::1",
      "fc00::1",
      "fe80::a",
      "::ffff:127.0.0.1",
      "2002:7f00:1::",
      "2001:db8::1",
    ]) {
      expect(publicAddress(address), address).toBe(false);
    }
    expect(publicAddress("1.1.1.1")).toBe(true);
    expect(publicAddress("2606:4700:4700::1111")).toBe(true);
  });

  it("checks the issuer, even when a proxy returns a successful HTML response", () => {
    const issuer = "https://login.example.org/realms/example";
    const url = new URL(issuer + "/.well-known/openid-configuration");
    expect(validDiscovery(url, JSON.stringify({ issuer }))).toBe(true);
    expect(validDiscovery(url, JSON.stringify({ issuer: "https://other.example.org" }))).toBe(false);
    expect(validDiscovery(url, "<html>Maintenance</html>")).toBe(false);
  });
});
