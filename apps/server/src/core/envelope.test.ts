import { describe, expect, it } from "vitest";
import { envelope, FORMATS, keyId, parseKeys, type Format } from "./envelope";
import examples from "./envelope-vectors.json" with { type: "json" };

const [first, second] = parseKeys(
  `${Buffer.alloc(32, 1).toString("base64")}, ${Buffer.alloc(32, 2).toString("base64")}`,
);
const old = [first!];
const both = [second!, first!];

/** An algorithm that does not exist yet. */
const v3: Format = {
  matches: (stored) => stored.startsWith("v3:"),
  seal: (key, plain) => `v3:${keyId(key)}:${Buffer.from(plain).toString("hex")}`,
  open: (key, stored) => {
    const [, id, text] = stored.split(":");
    return id === keyId(key) ? Buffer.from(text!, "hex").toString() : null;
  },
};

describe("envelope", () => {
  it("opens the examples shared by all Meldgrove apps", () => {
    const secrets = envelope(FORMATS, "v2");
    const own = examples.vectors.filter(({ format }) => format in FORMATS);
    expect(new Set(own.map(({ format }) => format))).toEqual(new Set(Object.keys(FORMATS)));
    for (const { key, plain, stored } of own) expect(secrets.decrypt(parseKeys(key), stored)).toBe(plain);
    for (const { key, id } of examples.keyIds) expect(keyId(parseKeys(key)[0]!)).toBe(id);
  });

  it.each(["v1", "v2"] as const)("refuses %s with another key or a changed character", (format) => {
    const secrets = envelope(FORMATS, format);
    const stored = secrets.encrypt(old, "secret");
    expect(secrets.decrypt(both, stored)).toBe("secret");
    expect(() => secrets.decrypt([second!], stored)).toThrow("no key");
    const at = stored.length - 5;
    const damaged = stored.slice(0, at) + (stored[at] === "A" ? "B" : "A") + stored.slice(at + 1);
    expect(() => secrets.decrypt(old, damaged)).toThrow("no key");
    expect(() => secrets.decrypt(old, "https://example.invalid")).toThrow("unknown format");
  });

  it("changes the key, then the algorithm, and back, without losing a value", () => {
    const formats = { ...FORMATS, v3 };
    const start = envelope(formats, "v1").encrypt(old, "secret");
    expect(envelope(formats, "v1").renew(old, start)).toBe(start);
    const rekeyed = envelope(formats, "v1").renew(both, start);
    expect(envelope(formats, "v1").decrypt([second!], rekeyed)).toBe("secret");
    const next = envelope(formats, "v3").renew(both, rekeyed);
    expect(next).toMatch(/^v3:/);
    const back = envelope(formats, "v2").renew(both, next);
    expect(back).toMatch(/^v2:/);
    expect(envelope(formats, "v2").decrypt([second!], back)).toBe("secret");
  });
});
