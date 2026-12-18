import path from "node:path";
import { text } from "node:stream/consumers";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { hubspotConfigSchema, type HubSpotConfig } from "@backup/shared/api/sources";
import type { Db } from "../db/client";
import { sources } from "../db/schema";
import { AppError } from "../http/errors";
import { dumpSnapshot, listSnapshots, sourceTag, type Repository } from "../restic/restic";
import { stagingDir } from "../sources/outline";

const count = z.number().int().nonnegative().nullish();
const summary = z.object({ segments: count, marketingEvents: count });

/** Once per older HubSpot source, preserve successful reads, even of empty categories. */
export async function inheritHubSpotCoverage(
  db: Db,
  sourceId: string,
  repository: Repository,
  signal: AbortSignal,
  saved: Required<HubSpotConfig>,
): Promise<HubSpotConfig> {
  const defaults = { ...saved };
  const [last] = await listSnapshots(repository, sourceTag(sourceId), signal);
  if (last) {
    const dump = dumpSnapshot(repository, {
      snapshotId: last.id,
      path: path.join(last.paths[0] ?? stagingDir(sourceId), "export.json"),
      signal,
    });
    try {
      const [content] = await Promise.all([text(dump.stream), dump.done]);
      // Missing means this export predates the category. A null count means
      // the read failed, so rely on any files kept from an earlier snapshot.
      const counts = summary.parse(JSON.parse(content));
      defaults.segments ||= counts.segments != null;
      defaults.marketingEvents ||= counts.marketingEvents != null;
    } catch {
      signal.throwIfAborted();
      throw new AppError(
        500,
        "hubspot_coverage",
        "Could not read the previous HubSpot export. Retry or choose both coverage options in the source settings.",
      );
    }
  }
  // Existing choices, including concurrent edits, always win.
  const [row] = await db
    .update(sources)
    .set({ config: sql`${JSON.stringify(defaults)}::jsonb || ${sources.config}` })
    .where(eq(sources.id, sourceId))
    .returning({ config: sources.config });
  return hubspotConfigSchema.parse(row!.config);
}
