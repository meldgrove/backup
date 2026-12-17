import { rm } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { SourceTest } from "@backup/shared/api/sources";
import { AppError } from "../http/errors";
import { chunkLimits, ChunkWriter, exportFile, spoolDir, spoolFiles } from "./export-spool";
import type { OutlineItem, OutlineSource } from "./outline";
import { sourceSecret, type SourceRow } from "./service";

const STATUSES = ["active", "unsubscribed", "unconfirmed", "bounced", "junk"] as const;
// MailerLite IDs can exceed Number.MAX_SAFE_INTEGER. Only decimal IDs enter paths.
const id = z.string().regex(/^\d{1,40}$/);
const definition = z.looseObject({ id, name: z.string() });
const definitionsPage = z.object({
  data: z.array(definition),
  meta: z.object({
    current_page: z.int().positive(),
    last_page: z.int().positive(),
    total: z.int().nonnegative(),
  }),
});
const subscriber = z.looseObject({
  id,
  email: z.string().min(1),
  status: z.enum(STATUSES),
  fields: z.record(z.string(), z.unknown()),
  // Keep the membership, not another copy of the group's changing statistics.
  groups: z.array(z.object({ id })),
});
const cursorMeta = z.object({ next_cursor: z.string().min(1).nullable() });
const subscribersPage = z.object({ data: z.array(subscriber), meta: cursorMeta });
const membersPage = z.object({ data: z.array(z.object({ id, status: z.enum(STATUSES) })), meta: cursorMeta });

const failed = (message: string) => new AppError(502, "mailerlite_failed", message);
const incomplete = () => failed("MailerLite returned an incomplete or unexpected response");

type ClientOptions = {
  fetchImpl?: typeof fetch;
  delay?: (ms: number) => Promise<void>;
};

/** Sequential GETs, at most 120 per minute. Never follow a returned URL or expose a response body in an error. */
function client(source: SourceRow, signal: AbortSignal, options: ClientOptions) {
  const token = sourceSecret(source, "accessToken");
  const delay = options.delay ?? ((ms) => sleep(ms, undefined, { signal }));
  let nextStart = 0;

  async function get<T>(path: string, params: Record<string, string>, schema: z.ZodType<T>): Promise<T> {
    const url = new URL(`https://connect.mailerlite.com/api/${path}`);
    url.search = new URLSearchParams(params).toString();
    for (let attempt = 0; ; attempt++) {
      const wait = nextStart - Date.now();
      if (wait > 0) await delay(wait);
      signal.throwIfAborted();
      nextStart = Date.now() + 510;
      const response = await (options.fetchImpl ?? fetch)(url, {
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
          "content-type": "application/json",
          "x-version": "2026-12-17",
        },
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
      }).catch(() => null);
      signal.throwIfAborted();
      if (response?.ok) {
        const result = schema.safeParse(await response.json().catch(() => null));
        if (!result.success) throw incomplete();
        return result.data;
      }
      await response?.body?.cancel().catch(() => undefined);
      if (response?.status === 401 || response?.status === 403) {
        throw failed("MailerLite refused access. Check the API token.");
      }
      if (attempt >= 3 || (response && response.status !== 429 && response.status < 500)) {
        throw failed(
          response ? `MailerLite returned HTTP ${response.status}` : "MailerLite could not be reached",
        );
      }
      const seconds = Number(response?.headers.get("retry-after"));
      await delay(1000 * (seconds > 0 && seconds <= 300 ? seconds : 2 ** attempt));
    }
  }

  async function definitions(path: "fields" | "groups" | "segments") {
    const rows: z.infer<typeof definition>[] = [];
    const seen = new Set<string>();
    for (let page = 1; ; page++) {
      const { data, meta } = await get(path, { page: String(page) }, definitionsPage);
      if (meta.current_page !== page || meta.last_page < page) throw incomplete();
      for (const row of data) {
        if (seen.has(row.id)) throw incomplete();
        seen.add(row.id);
        rows.push(row);
      }
      if (page === meta.last_page) {
        if (rows.length !== meta.total) throw incomplete();
        return rows;
      }
      if (!data.length) throw incomplete();
    }
  }

  /** Subscribers and segment members use cursors, unlike the numbered definition pages. */
  async function* pages<T>(
    path: string,
    params: Record<string, string>,
    schema: z.ZodType<{
      data: T[];
      meta: z.infer<typeof cursorMeta>;
    }>,
  ) {
    const seen = new Set<string>();
    const query: Record<string, string> = { ...params, limit: "1000" };
    for (;;) {
      const { data, meta } = await get(path, query, schema);
      yield data;
      const cursor = meta.next_cursor;
      if (cursor === null) return;
      if (!data.length || seen.has(cursor)) throw incomplete();
      seen.add(cursor);
      query.cursor = cursor;
    }
  }

  return { get, definitions, pages };
}

export async function testMailerLite(source: SourceRow, options: ClientOptions = {}): Promise<SourceTest> {
  const signal = AbortSignal.timeout(90_000);
  const sizes = { bytes: null, freeBytes: null };
  try {
    const { total } = await client(source, signal, options).get(
      "subscribers",
      { limit: "0" },
      z.object({ total: z.int().nonnegative() }),
    );
    return {
      ok: true,
      message: `MailerLite reports ${total} ${total === 1 ? "subscriber" : "subscribers"}.`,
      items: total,
      ...sizes,
    };
  } catch (error) {
    const message = signal.aborted
      ? "MailerLite did not answer in time"
      : error instanceof AppError
        ? error.message
        : "Check the stored MailerLite API token";
    return { ok: false, message, items: null, ...sizes };
  }
}

/** Finish every list before restic starts. A failed page must never look like deleted subscribers. */
export function mailerliteOutline(
  source: SourceRow,
  options: ClientOptions & { signal: AbortSignal; log: (line: string) => Promise<void> },
): OutlineSource {
  const api = client(source, options.signal, options);
  const spool = spoolDir(source.id);
  const files = spoolFiles(spool, options.signal);
  const limits = chunkLimits(5000);

  return {
    async list() {
      await rm(spool, { recursive: true, force: true });
      await options.log("Reading MailerLite fields, groups and segments");
      const fields = await api.definitions("fields");
      const groups = await api.definitions("groups");
      const segments = await api.definitions("segments");
      const items: OutlineItem[] = [
        exportFile("fields.json", fields),
        exportFile("groups.json", groups),
        exportFile("segments.json", segments),
      ];

      await options.log("Reading MailerLite subscribers and their groups");
      const records = new ChunkWriter(spool, "subscribers", "records", limits);
      try {
        const params = { include: "groups", sort: "id", "filter[status]": STATUSES.join(",") };
        for await (const page of api.pages("subscribers", params, subscribersPage)) {
          for (const row of page) await records.add(row.id, JSON.stringify(row));
        }
        items.push(...(await records.finish()));
      } finally {
        await records.discard();
      }

      await options.log(
        `Read ${records.lines} subscribers. Reading memberships of ${segments.length} segments`,
      );
      for (const segment of segments) {
        // This endpoint defaults to active and takes one status at a time.
        for (const status of STATUSES) {
          const folder = `segments/${segment.id}`;
          const members = new ChunkWriter(spool, folder, status, limits);
          try {
            for await (const page of api.pages(
              `${folder}/subscribers`,
              { "filter[status]": status },
              membersPage,
            )) {
              for (const row of page) {
                if (row.status !== status) throw incomplete();
                await members.add(row.id, JSON.stringify(row));
              }
            }
            items.push(...(await members.finish()));
          } finally {
            await members.discard();
          }
        }
      }
      return { items };
    },
    async fetch(batch, root) {
      const failures = await files.fetch(batch, root);
      if (failures.length) throw failed("Could not stage the complete MailerLite export");
      return [];
    },
    close: files.close,
  };
}
