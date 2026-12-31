import type { Pool } from "pg";

/** A column with stored secrets: a text column holds one, a JSON column any number inside its value. */
export type SecretColumn = {
  table: string;
  column: string;
  /** JSON: the names of the fields with secrets, at any depth. Without it, every text in the column is one. */
  fields?: string[];
  /** The field, or the column itself, in which an earlier release stored a web address as it is. The app encrypts it when it starts. */
  plainUrl?: string;
  /** The rows expire, and nobody can enter their secrets again: one that cannot be read is no problem to solve. */
  expires?: boolean;
  /** SQL condition of rows to leave for the next run, because the app holds on to the stored value. */
  inUse?: string;
};

export type Rotation = {
  /** Values encrypted again. */
  renewed: number;
  /** Values that already had the current key and format. */
  current: number;
  /** Values no configured key opens or no format reads, per column (`table.column`). */
  unreadable: Record<string, number>;
  /** Rows in use or changed at the same moment; the next run takes them. */
  busy: number;
};

type Cipher = { isSealed: (value: string) => boolean; renew: (value: string) => string };

const BATCH = 500;
const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

/**
 * Encrypts every stored secret again that an older key or format made. The
 * app may run meanwhile: a row changes only if it still holds the value read.
 */
export async function rotateSecrets(db: Pool, columns: SecretColumn[], cipher: Cipher): Promise<Rotation> {
  const result: Rotation = { renewed: 0, current: 0, unreadable: {}, busy: 0 };
  for (const { table, column, fields, plainUrl, expires, inUse = "false" } of columns) {
    const [from, field, place] = [quoted(table), quoted(column), `${table}.${column}`];
    const { rows: types } = await db.query<{ type: string }>(
      `SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute
       WHERE attrelid = $1::regclass AND attname = $2`,
      [from, column],
    );
    const type = types[0]?.type;
    if (!type) throw new Error(`No column ${place}`);
    const json = type === "jsonb" || type === "json";
    const { rows: ids } = await db.query<{ id: string }>(
      `SELECT ctid::text AS id FROM ${from} WHERE ${field} IS NOT NULL`,
    );
    for (let start = 0; start < ids.length; start += BATCH) {
      const { rows } = await db.query<{ id: string; value: string }>(
        `SELECT ctid::text AS id, ${field}::text AS value FROM ${from}
         WHERE ctid = ANY($1::tid[]) AND ${field} IS NOT NULL`,
        [ids.slice(start, start + BATCH).map((row) => row.id)],
      );
      result.busy += Math.min(BATCH, ids.length - start) - rows.length;
      for (const { id, value } of rows) {
        let changed = 0;
        const renew = (text: string, name: string) => {
          if (!text || (name === plainUrl && /^https?:/i.test(text))) return text;
          let next: string;
          try {
            next = cipher.renew(text);
          } catch {
            if ((!json || !fields || fields.includes(name)) && !expires)
              result.unreadable[place] = (result.unreadable[place] ?? 0) + 1;
            return text;
          }
          if (next === text) result.current++;
          else changed++;
          return next;
        };
        const next = json
          ? JSON.stringify(
              JSON.parse(value, (key, item: unknown) => (typeof item === "string" ? renew(item, key) : item)),
            )
          : renew(value, column);
        if (!changed) continue;
        const { rowCount } = await db.query(
          `UPDATE ${from} SET ${field} = $1::text::${type} 
           WHERE ctid = $2::tid AND ${field}::text = $3 AND NOT coalesce(${inUse}, false)`,
          [next, id, value],
        );
        if (rowCount) result.renewed += changed;
        else result.busy++;
      }
    }
  }
  return result;
}

/**
 * A value to save, with every secret in it encrypted by the current key. Use it
 * where a save keeps stored secrets: a rotation may have finished since they
 * were read, and the old key may be gone soon.
 */
export function renewSecrets<T>(value: T, cipher: Cipher): T {
  return JSON.parse(JSON.stringify(value), (_, item: unknown) => {
    if (typeof item !== "string" || !cipher.isSealed(item)) return item;
    try {
      return cipher.renew(item);
    } catch {
      return item;
    }
  }) as T;
}

/** What the operator reads, and whether the old keys can go. */
export function describeRotation({ renewed, current, unreadable, busy }: Rotation) {
  const lost = Object.entries(unreadable);
  const lines = [`Encrypted again: ${renewed}. Already current: ${current}.`];
  for (const [place, count] of lost)
    lines.push(
      `Cannot be read: ${count} in ${place}. Add the key to ENCRYPTION_KEY, or enter the secret again.`,
    );
  if (busy) lines.push(`In use or changed meanwhile: ${busy}. Run the command again.`);
  const done = lost.length === 0 && busy === 0;
  if (done && renewed) lines.push("Run the command again before you remove an old key: it must report 0.");
  return { lines, done };
}
