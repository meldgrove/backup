import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { S3BucketConfig, SourceTest } from "@backup/shared/api/sources";
import { freeBytes, outlineStateDir, stagingDir, type OutlineItem, type OutlineSource } from "./outline";
import { copyListed, countRemote, listRemote, rclone, rcloneSummary, type Remote } from "./rclone";
import { sourceSecret, type SourceRow } from "./service";
import { skipOf, skipRules } from "./skip";

/*
 * An S3-compatible bucket through rclone, for example the files an app keeps
 * in a bucket (Meldgrove Library's originals). The remote exists only in
 * rclone's environment (provider Other: endpoint, region, the key); rclone
 * only reads from it. The backup (outline.ts) downloads only the objects
 * (of the bucket, or of one folder in it) whose size or upload time changed.
 */

/** The server's upload time stands for the modification time: no extra request per object. */
const SERVER_TIME = ["--use-server-modtime"];

/** The rclone remote of the source, and the bucket (and folder) on it. */
export function remoteOf(source: Pick<SourceRow, "config">, secretAccessKey: string): Remote {
  const bucket = source.config as S3BucketConfig;
  const env: Record<string, string> = {
    RCLONE_CONFIG_S3SOURCE_TYPE: "s3",
    RCLONE_CONFIG_S3SOURCE_PROVIDER: "Other",
    RCLONE_CONFIG_S3SOURCE_ENDPOINT: bucket.endpoint,
    RCLONE_CONFIG_S3SOURCE_ACCESS_KEY_ID: bucket.accessKeyId,
    RCLONE_CONFIG_S3SOURCE_SECRET_ACCESS_KEY: secretAccessKey,
  };
  if (bucket.region) env.RCLONE_CONFIG_S3SOURCE_REGION = bucket.region;
  // The trailing slash makes the folder a folder: without it, an object with the folder's name
  // would be copied instead of what is in the folder.
  return { env, path: `s3source:${bucket.bucket}${bucket.prefix ? `/${bucket.prefix}/` : ""}` };
}

/** Can the key read the bucket, and how much is there? */
export async function testS3Bucket(source: SourceRow): Promise<SourceTest> {
  const remote = remoteOf(source, sourceSecret(source, "secretAccessKey"));
  const access = await rclone(
    ["lsf", remote.path, "--max-depth", "1"],
    remote.env,
    AbortSignal.timeout(60_000),
  );
  if (access.code !== 0) {
    return {
      ok: false,
      message: `The bucket refused: ${rcloneSummary(access.errors, `rclone exited with ${access.code}`)}`,
      items: null,
      bytes: null,
      freeBytes: null,
    };
  }
  const skip = skipRules(skipOf(source.config));
  const counting = AbortSignal.timeout(180_000);
  let counted: Awaited<ReturnType<typeof countRemote>> | null = null;
  try {
    counted = await countRemote(remote, { args: SERVER_TIME, what: "The bucket", signal: counting, skip });
  } catch (error) {
    if (!counting.aborted) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : "The bucket refused",
        items: null,
        bytes: null,
        freeBytes: null,
      };
    }
  }
  return {
    ok: true,
    message: !counted
      ? "The bucket answers. Counting the objects took too long; the first backup shows the size."
      : counted.items + counted.skipped.items === 0
        ? "The bucket answers, but holds no objects here. Check the bucket's and the folder's names."
        : "The bucket answers.",
    items: counted?.items ?? null,
    bytes: counted?.bytes ?? null,
    freeBytes: await freeBytes(stagingDir(source.id)),
    ...(skip && counted ? { skipped: counted.skipped } : {}),
  };
}

/** The source for the backup: lists the bucket (or folder), downloads the objects it is given. */
export function s3BucketOutline(
  source: SourceRow,
  options: { signal: AbortSignal; log: (line: string) => Promise<void> },
): OutlineSource {
  const remote = remoteOf(source, sourceSecret(source, "secretAccessKey"));
  return {
    skip: skipRules(skipOf(source.config)),
    async list() {
      await options.log("Listing the bucket");
      const items: OutlineItem[] = [];
      await listRemote(remote, {
        args: ["--files-only", ...SERVER_TIME],
        what: "The bucket",
        signal: options.signal,
        onEntry: (entry) => {
          items.push({
            path: entry.path,
            version: `${entry.size}|${entry.modTime}`,
            size: Math.max(0, entry.size),
            modTime: new Date(entry.modTime),
          });
        },
      });
      return { items };
    },
    async fetch(batch, root) {
      await mkdir(outlineStateDir(source.id), { recursive: true });
      const { errors } = await copyListed(remote, {
        paths: batch.map((item) => item.path),
        destination: root,
        listFile: path.join(outlineStateDir(source.id), "download.txt"),
        args: SERVER_TIME,
        what: "Downloading from the bucket",
        signal: options.signal,
      });
      return errors.map((error) => ({ path: error.object, message: error.message }));
    },
  };
}
