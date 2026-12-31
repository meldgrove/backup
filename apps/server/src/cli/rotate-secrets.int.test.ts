import { DEFAULT_RETENTION } from "@backup/shared/api/schedule";
import { sourceInputSchema } from "@backup/shared/api/sources";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetConfigForTests } from "../config";
import { decryptSecret, encryptSecret } from "../core/crypto";
import { envelope, FORMATS, parseKeys } from "../core/envelope";
import { writeSetting } from "../core/settings";
import { getDb, getPool } from "../db/client";
import { operator } from "../auth/principal";
import { createSource, updateSource } from "../sources/service";
import { createUser, resetDatabase } from "../test/helpers";
import { runCli } from "./main";

const OLD = process.env.ENCRYPTION_KEY!;
const NEW = Buffer.alloc(32, 8).toString("base64");

function useKeys(value: string) {
  process.env.ENCRYPTION_KEY = value;
  resetConfigForTests();
}

/** Every value of `encryptSecret`, found by looking at every column of the database. */
async function sealedValues() {
  const { rows: columns } = await getPool().query<{ table: string; column: string }>(
    `SELECT table_name AS "table", column_name AS "column" FROM information_schema.columns
     WHERE table_schema = 'public' AND data_type IN ('text', 'jsonb')`,
  );
  const found: string[] = [];
  for (const { table, column } of columns) {
    const { rows } = await getPool().query<{ value: string }>(
      `SELECT "${column}"::text AS value FROM "${table}" WHERE "${column}"::text ~ 'v[12]:'`,
    );
    for (const { value } of rows)
      for (const [stored] of value.matchAll(/v[12]:[\w+/=:-]+/g)) found.push(stored);
  }
  return found.toSorted();
}

/** One value in every column that can hold one. */
async function seed() {
  const user = await createUser();
  const value = JSON.stringify({
    password: encryptSecret("repository"),
    secretAccessKey: encryptSecret("bucket"),
  });
  await getPool().query("INSERT INTO settings (key, value) VALUES ('target', $1)", [value]);
  await getPool().query(
    `INSERT INTO sources (kind, name, schedule, retention, secrets) VALUES ('personio', 'Example', '{}', '{}', $1)`,
    [JSON.stringify({ clientSecret: encryptSecret("client") })],
  );
  await getPool().query(
    `INSERT INTO sessions (token, user_id, expires_at, native_logout_hint) VALUES ('t', $1, now(), $2)`,
    [user.id, encryptSecret("logout")],
  );
}

async function rotate() {
  let output = "";
  const write = (text: string) => void (output += text);
  const code = await runCli(["rotate-secrets"], {
    readStdin: async () => "",
    out: write,
    err: write,
    stdoutIsTerminal: false,
  });
  return { code, output };
}

describe("cli rotate-secrets", () => {
  beforeEach(resetDatabase);
  afterEach(() => useKeys(OLD));

  it("moves every stored credential to the first key, so the old one can go", async () => {
    await seed();
    const plain = (await sealedValues()).map(decryptSecret).toSorted();
    expect(plain).toHaveLength(4);
    useKeys(`${NEW},${OLD}`);
    expect(await rotate()).toMatchObject({ code: 0, output: expect.stringContaining("Encrypted again: 4.") });
    expect(await rotate()).toMatchObject({ code: 0, output: expect.stringContaining("Encrypted again: 0.") });
    useKeys(NEW);
    expect((await sealedValues()).map(decryptSecret).toSorted()).toEqual(plain);
  });

  it("writes the format earlier releases read, and reads the next one", () => {
    expect(encryptSecret("secret")).toMatch(/^v1:/);
    expect(decryptSecret(envelope(FORMATS, "v2").encrypt(parseKeys(OLD), "secret"))).toBe("secret");
  });

  it("saves a kept credential with the first key", async () => {
    const kept = { password: encryptSecret("kept") };
    useKeys(`${NEW},${OLD}`);
    await writeSetting(getDb(), "email", kept);
    useKeys(NEW);
    expect(decryptSecret((await sealedValues())[0]!)).toBe("kept");
  });

  it("saves a source's kept credential with the first key", async () => {
    const actor = operator("test");
    const edit = (token: string) =>
      sourceInputSchema.parse({
        kind: "notion",
        name: "Notion",
        enabled: true,
        schedule: { type: "daily", time: "02:00" },
        retention: DEFAULT_RETENTION,
        secrets: { token },
      });
    const { row } = await createSource(getDb(), edit("ntn_example"), actor);
    useKeys(`${NEW},${OLD}`);
    await updateSource(getDb(), row.id, edit(""), actor);
    useKeys(NEW);
    expect((await sealedValues()).map(decryptSecret)).toEqual(["ntn_example"]);
  });

  it("reports what no key opens, and leaves it", async () => {
    await seed();
    const before = await sealedValues();
    useKeys(NEW);
    expect(await rotate()).toMatchObject({ code: 1, output: expect.stringContaining("Cannot be read: ") });
    expect(await sealedValues()).toEqual(before);
  });

  it("reports a damaged credential, but no other text that looks like one", async () => {
    const save = (value: object) =>
      getPool().query(
        "INSERT INTO settings (key, value) VALUES ('example', $1) ON CONFLICT (key) DO UPDATE SET value = $1",
        [JSON.stringify(value)],
      );
    const sealed = encryptSecret("secret");
    await save({ name: "v1:ops:eu:team", heartbeatUrl: "https://example.org", password: sealed });
    expect(await rotate()).toMatchObject({ code: 0 });
    for (const damaged of [
      "https://example.org",
      sealed.slice(1),
      `v2:${sealed.slice(3, 30)}\n${sealed.slice(30)}`,
    ]) {
      await save({ name: "v1:ops:eu:team", password: damaged });
      expect(await rotate()).toMatchObject({ code: 1, output: expect.stringContaining("settings.value") });
    }
  });
});
