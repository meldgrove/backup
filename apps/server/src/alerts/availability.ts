import { lookup } from "node:dns";
import { get } from "node:https";
import { BlockList, isIP } from "node:net";
import { and, eq, sql } from "drizzle-orm";
import * as Sentry from "@sentry/node";
import { healthUrlSchema } from "@backup/shared/api/monitoring";
import type { Db } from "../db/client";
import { sources } from "../db/schema";

// Only globally routable unicast destinations. Check at socket lookup, with no second resolution.
const excluded = new BlockList();
for (const range of [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/3",
  "2001::/23",
  "2001:db8::/32",
  "2002::/16",
  "3fff::/20",
]) {
  const [address, bits] = range.split("/");
  excluded.addSubnet(address!, Number(bits), address!.includes(":") ? "ipv6" : "ipv4");
}

export function publicAddress(address: string) {
  if (isIP(address) === 4) return !excluded.check(address);
  return isIP(address) === 6 && /^[23][0-9a-f]{3}:/i.test(address) && !excluded.check(address, "ipv6");
}

const discovery = "/.well-known/openid-configuration";
export function validDiscovery(url: URL, body: string) {
  try {
    const metadata = JSON.parse(body) as { issuer?: unknown };
    return metadata.issuer === url.href.slice(0, -discovery.length);
  } catch {
    return false;
  }
}

/** A single GET. No redirects, ambient credentials, connection reuse or response content in logs. */
export async function probe(endpoint: string): Promise<string | null> {
  const url = new URL(healthUrlSchema.parse(endpoint));
  return Sentry.suppressTracing(
    () =>
      new Promise<string | null>((resolve) => {
        const request = get(
          url,
          {
            agent: false,
            signal: AbortSignal.timeout(5000),
            lookup(host, options, callback) {
              lookup(host, { all: true }, (error, records) => {
                const addresses = records?.filter((item) => publicAddress(item.address));
                const address = addresses?.[0];
                if (error || !address) return callback(error ?? new Error("No public address"), "", 4);
                if (options.all) callback(null, addresses);
                else callback(null, address.address, address.family);
              });
            },
          },
          (response) => {
            const code = response.statusCode ?? 0;
            if (code < 200 || code >= 300 || !url.pathname.endsWith(discovery)) {
              resolve(code >= 200 && code < 300 ? null : `HTTP ${code}`);
              response.destroy();
              return;
            }
            let body = "";
            response.setEncoding("utf8");
            response.on("data", (chunk: string) => {
              body += chunk;
              if (body.length > 65536) response.destroy();
            });
            response.on("end", () => resolve(validDiscovery(url, body) ? null : "Invalid issuer discovery"));
            response.on("error", () => resolve("Incomplete response"));
            response.on("close", () => resolve("Incomplete response"));
          },
        );
        request.on("error", () => resolve("Unreachable or timed out"));
      }),
  );
}

export async function checkAvailability(db: Db, now = new Date(), check = probe) {
  const rows = await db
    .select()
    .from(sources)
    .where(and(eq(sources.enabled, true), sql`${sources.monitoring}->>'healthUrl' is not null`));
  await Promise.all(
    rows.map(async (row) => {
      const url = row.monitoring!.healthUrl!;
      const message = await check(url).catch(() => "Unreachable or timed out");
      const failures = message === null ? 0 : (row.availability?.failures ?? 0) + 1;
      // Merge the sample into the live row. The alert worker may have acknowledged
      // the previous incident while this probe was in flight.
      const at = now.toISOString();
      const sample = { at, failures, message, ...(failures === 3 ? { pending: at } : {}) };
      await db
        .update(sources)
        .set({
          availability: sql`coalesce(${sources.availability}, '{}'::jsonb) || ${JSON.stringify(sample)}::jsonb`,
        })
        .where(
          and(
            eq(sources.id, row.id),
            eq(sources.enabled, true),
            sql`${sources.monitoring}->>'healthUrl' = ${url}`,
          ),
        );
    }),
  );
}
