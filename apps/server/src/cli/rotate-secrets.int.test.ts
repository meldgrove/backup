import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetConfigForTests } from "../config";
import { decryptSecret, encryptSecret } from "../core/crypto";
import { getPool } from "../db/client";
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

  it("reports what no key opens, and leaves it", async () => {
    await seed();
    const before = await sealedValues();
    useKeys(NEW);
    expect(await rotate()).toMatchObject({ code: 1, output: expect.stringContaining("Cannot be read: ") });
    expect(await sealedValues()).toEqual(before);
  });
});
