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
      configWith({ AUTH_SECRET: example, NODE_ENV: "development", APP_URL: "https://backups.example.org" }),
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
