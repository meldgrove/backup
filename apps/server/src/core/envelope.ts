import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/*
 * Stored secrets whose encryption can be replaced. Every value names its
 * format, a format stands for one fixed algorithm, and a new algorithm is a
 * new format. The apps read every format in `FORMATS` and write one, so a
 * value never chooses an algorithm that is not listed here.
 *
 * Every Meldgrove server app keeps a copy of this file and of
 * `envelope-vectors.json`, which all copies must open.
 */

export type Format = {
  /** Whether a stored value is in this format. */
  matches: (stored: string) => boolean;
  seal: (key: Buffer, plain: string) => string;
  /** The text, or null when this key does not open it. */
  open: (key: Buffer, stored: string) => string | null;
};

const NONCE = 12;
const TAG = 16;

function sealGcm(key: Buffer, plain: string, header: string) {
  const nonce = randomBytes(NONCE);
  const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG });
  cipher.setAAD(Buffer.from(header));
  const text = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return { nonce, text, tag: cipher.getAuthTag() };
}

function openGcm(key: Buffer, header: string, nonce: Buffer, text: Buffer, tag: Buffer): string | null {
  if (nonce.length !== NONCE || tag.length !== TAG) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: TAG });
    decipher.setAAD(Buffer.from(header));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(text), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/** A key of its own per purpose, so formats never share one. */
const derive = (key: Buffer, purpose: string, length: number) =>
  Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), `meldgrove secret ${purpose}`, length));

/** Names a key without revealing it: eight hexadecimal characters. */
export const keyId = (key: Buffer) => derive(key, "key id", 4).toString("hex");

/** `v1:<nonce>:<tag>:<text>`: AES-256-GCM with the key itself. */
const v1: Format = {
  matches: (stored) => /^v1:[^:]+:[^:]+:[^:]*$/.test(stored),
  seal(key, plain) {
    const { nonce, text, tag } = sealGcm(key, plain, "");
    return ["v1", ...[nonce, tag, text].map((part) => part.toString("base64"))].join(":");
  },
  open(key, stored) {
    const [nonce, tag, text] = stored
      .split(":")
      .slice(1)
      .map((part) => Buffer.from(part, "base64"));
    return openGcm(key, "", nonce!, text!, tag!);
  },
};

/** `v2:<key id>:<nonce, text and tag>`: AES-256-GCM with a derived key; the header is authenticated. */
const v2: Format = {
  matches: (stored) => /^v2:[0-9a-f]{8}:[\w-]+$/.test(stored),
  seal(key, plain) {
    const header = `v2:${keyId(key)}`;
    const { nonce, text, tag } = sealGcm(derive(key, "v2", 32), plain, header);
    return `${header}:${Buffer.concat([nonce, text, tag]).toString("base64url")}`;
  },
  open(key, stored) {
    const header = `v2:${keyId(key)}`;
    if (!stored.startsWith(`${header}:`)) return null;
    const data = Buffer.from(stored.slice(header.length + 1), "base64url");
    if (data.length < NONCE + TAG) return null;
    return openGcm(
      derive(key, "v2", 32),
      header,
      data.subarray(0, NONCE),
      data.subarray(NONCE, -TAG),
      data.subarray(-TAG),
    );
  },
};

export const FORMATS = { v1, v2 } satisfies Record<string, Format>;

/** ENCRYPTION_KEY: one key or several, separated by commas; 32 bytes each, base64. The first one encrypts. */
export function parseKeys(value: string): Buffer[] {
  const keys = value.split(",").map((key) => Buffer.from(key.trim(), "base64"));
  if (keys.some((key) => key.length !== 32)) throw new Error("Must be 32 bytes, base64-encoded");
  return keys;
}

/** `unknown format`: no format reads it. `no key`: no configured key opens it, or it is damaged. */
export class EnvelopeError extends Error {
  override name = "EnvelopeError";
  readonly reason: "unknown format" | "no key";
  constructor(reason: "unknown format" | "no key") {
    super(reason);
    this.reason = reason;
  }
}

/** Encrypts in the format `write` and reads all of `formats`. */
export function envelope<Name extends string>(formats: Record<Name, Format>, write: NoInfer<Name>) {
  const formatOf = (stored: string) =>
    Object.values<Format>(formats).find((format) => format.matches(stored));

  function open(keys: Buffer[], stored: string) {
    const format = formatOf(stored);
    if (!format) throw new EnvelopeError("unknown format");
    for (const [index, key] of keys.entries()) {
      const plain = format.open(key, stored);
      if (plain !== null) return { plain, current: format === formats[write] && index === 0 };
    }
    throw new EnvelopeError("no key");
  }

  return {
    isSealed: (stored: string) => formatOf(stored) !== undefined,
    encrypt: (keys: Buffer[], plain: string) => formats[write].seal(keys[0]!, plain),
    decrypt: (keys: Buffer[], stored: string) => open(keys, stored).plain,
    /** The same value when the first key and the written format made it, otherwise encrypted again. */
    renew(keys: Buffer[], stored: string) {
      const { plain, current } = open(keys, stored);
      return current ? stored : formats[write].seal(keys[0]!, plain);
    },
  };
}
