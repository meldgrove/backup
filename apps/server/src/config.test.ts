import { afterEach, describe, expect, it } from "vitest";
import { config, resetConfigForTests } from "./config";

const original = { ...process.env };

function configWith(values: Record<string, string>) {
  Object.assign(process.env, values);
  resetConfigForTests();
  return () => config();
}

describe("config", () => {
  afterEach(() => {
    process.env = { ...original };
    resetConfigForTests();
  });

  it("refuses the example secrets when the app is in use (https or production)", () => {
    const example = "development-secret-development-secret";
    const exampleKey = "ZGV2ZWxvcG1lbnQta2V5LWRldmVsb3BtZW50LWtleSE=";
    expect(
      configWith({ AUTH_SECRET: example, ENCRYPTION_KEY: exampleKey, NODE_ENV: "development" }),
    ).not.toThrow();
    expect(
      configWith({ AUTH_SECRET: example, NODE_ENV: "development", APP_URL: "https://backup.example.org" }),
    ).toThrow(/AUTH_SECRET: Replace the example value/);
    expect(
      configWith({ ENCRYPTION_KEY: exampleKey, NODE_ENV: "production", APP_URL: "http://localhost:3000" }),
    ).toThrow(/ENCRYPTION_KEY: Replace the example value/);
  });

  it("needs a 32-byte encryption key", () => {
    expect(configWith({ ENCRYPTION_KEY: Buffer.alloc(16, 1).toString("base64") })).toThrow(
      /ENCRYPTION_KEY: Must be 32 bytes/,
    );
  });

  it("reads the configured administrator groups", () => {
    const settings = configWith({
      ADMIN_GROUPS: "/it, /backup-admins",
    })();
    expect(settings.adminGroups).toEqual(["/it", "/backup-admins"]);
  });

  it("uses one native origin and caps the session independently of the external defaults", () => {
    const native = {
      IAM_NATIVE: "1",
      OIDC_ISSUER: "https://login.example.org",
      ADMIN_GROUPS: "",
      SUPERADMIN_GROUPS: "",
      SESSION_HOURS: "48",
    };
    expect(configWith(native)()).toMatchObject({
      IAM_NATIVE: true,
      SESSION_HOURS: 12,
      OIDC_SCOPES: "openid profile email groups",
    });
    for (const OIDC_ISSUER of [
      "https://login.example.org/realm",
      "http://login.example.org",
      "https://user@login.example.org",
    ])
      expect(configWith({ ...native, OIDC_ISSUER })).toThrow(/OIDC_ISSUER/);
    expect(configWith({ ...native, ADMIN_GROUPS: "/admins" })).toThrow(/IAM_NATIVE/);
    expect(configWith({ ...native, SUPERADMIN_GROUPS: "/owners" })).toThrow(/IAM_NATIVE/);
    expect(configWith({ ...native, IAM_NATIVE: "true" })).toThrow(/IAM_NATIVE/);
  });

  it("restricts the ZITADEL pilot to a separate credential and three local HTTPS origins", () => {
    const pilot = {
      APP_URL: "https://backup.localhost:9443",
      IAM_NATIVE: "1",
      OIDC_ISSUER: "https://login.localhost:9443",
      IAM_ORIGIN: "https://iam.localhost:9443",
      IAM_ZITADEL_TOKEN: "a".repeat(64),
      OIDC_CLIENT_SECRET: "separate",
      ADMIN_GROUPS: "",
      SUPERADMIN_GROUPS: "",
    };
    expect(configWith(pilot)().OIDC_SCOPES).toBe("openid profile email");
    for (const override of [
      { IAM_NATIVE: "0" },
      { IAM_ORIGIN: "" },
      { IAM_ZITADEL_TOKEN: "" },
      { IAM_ZITADEL_TOKEN: "short" },
      { OIDC_CLIENT_SECRET: pilot.IAM_ZITADEL_TOKEN },
      { APP_URL: "https://backup.localhost:9444" },
      { OIDC_ISSUER: "https://login.example.invalid:9443" },
      { IAM_ORIGIN: pilot.IAM_ORIGIN + "/" },
      { IAM_ORIGIN: "https://iam.localhost.example.invalid:9443" },
    ])
      expect(configWith({ ...pilot, ...override })).toThrow(/IAM_ZITADEL_TOKEN/);
  });

  it("requires explicit bundled mode, dedicated credentials and three distinct HTTPS origins", () => {
    const bundle = {
      APP_URL: "https://backup.example.invalid",
      IAM_NATIVE: "1",
      IAM_BUNDLED: "1",
      OIDC_ISSUER: "https://login.example.invalid",
      IAM_ORIGIN: "https://iam.example.invalid",
      IAM_ZITADEL_TOKEN: "a".repeat(64),
      OIDC_CLIENT_SECRET: "separate",
      ADMIN_GROUPS: "",
      SUPERADMIN_GROUPS: "",
      SESSION_HOURS: "48",
    };
    expect(configWith(bundle)()).toMatchObject({
      IAM_BUNDLED: true,
      OIDC_SCOPES: "openid profile email",
      SESSION_HOURS: 12,
    });
    for (const change of [
      { IAM_NATIVE: "0" },
      { IAM_BUNDLED: "0" },
      { IAM_BUNDLED: "true" },
      { IAM_ORIGIN: "" },
      { IAM_ZITADEL_TOKEN: "" },
      { IAM_ZITADEL_TOKEN: "A".repeat(64) },
      { OIDC_CLIENT_SECRET: bundle.IAM_ZITADEL_TOKEN },
      { APP_URL: bundle.OIDC_ISSUER },
      { IAM_ORIGIN: bundle.OIDC_ISSUER },
      { IAM_ORIGIN: bundle.APP_URL },
      { SUPERADMIN_GROUPS: "owners" },
    ])
      expect(configWith({ ...bundle, ...change })).toThrow();
    for (const host of [
      "http://login.example.invalid",
      "https://login.example.invalid:444",
      "https://user@login.example.invalid",
      "https://login.example.invalid/",
      "https://login.example.invalid?query",
      "https://login.example.invalid#fragment",
      "https://127.0.0.1",
      "https://[::1]",
      "https://localhost",
      "https://login.localhost",
      "https://iam.localhost.",
      " https://example.invalid",
    ]) {
      for (const key of ["APP_URL", "IAM_ORIGIN", "OIDC_ISSUER"])
        expect(configWith({ ...bundle, [key]: host })).toThrow();
    }
  });

  it("requires a separate superadmin group", () => {
    expect(configWith({ ADMIN_GROUPS: "/staff, /admins", SUPERADMIN_GROUPS: "/admins" })).toThrow(
      /SUPERADMIN_GROUPS/,
    );
  });

  it("checks the time zone", () => {
    expect(configWith({ TZ: "Europe/Berlin" })().TZ).toBe("Europe/Berlin");
    expect(configWith({ TZ: "Mars/Olympus" })).toThrow(/Not a time zone/);
  });

  it("switches the update button off with an empty UPDATER_URL, and defaults it otherwise", () => {
    delete process.env.UPDATER_URL;
    expect(configWith({})().UPDATER_URL).toBe("http://updater:8080");
    expect(configWith({ UPDATER_URL: "" })().UPDATER_URL).toBe("");
    expect(configWith({ UPDATER_URL: "http://localhost:8080/" })().UPDATER_URL).toBe("http://localhost:8080");
  });

  it("sends no updater token when UPDATER_TOKEN is empty, and refuses one with spaces", () => {
    delete process.env.UPDATER_TOKEN;
    expect(configWith({})().UPDATER_TOKEN).toBeUndefined();
    expect(configWith({ UPDATER_TOKEN: "" })().UPDATER_TOKEN).toBeUndefined();
    expect(configWith({ UPDATER_TOKEN: "0123abcd" })().UPDATER_TOKEN).toBe("0123abcd");
    expect(configWith({ UPDATER_TOKEN: "two words" })).toThrow(/UPDATER_TOKEN: Only visible ASCII/);
  });
});
