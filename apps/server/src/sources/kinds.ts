import type { SourceKind, SourceTest } from "@backup/shared/api/sources";
import type { Db } from "../db/client";
import type { Repository } from "../restic/restic";
import { inheritHubSpotCoverage } from "../worker/hubspot";
import { githubOutline, testGithub } from "./github";
import { gmailOutline, testGmail } from "./gmail";
import { driveOutline, testDrive } from "./google-drive";
import { hubspotOutline, testHubSpot } from "./hubspot";
import { mailerliteOutline, testMailerLite } from "./mailerlite";
import { notionOutline, testNotion } from "./notion";
import type { OutlineSource } from "./outline";
import { personioOutline, testPersonio } from "./personio";
import { s3BucketOutline, testS3Bucket } from "./s3-bucket";
import type { SourceRow } from "./service";
import { tallyOutline, testTally } from "./tally";

/** What a backup hands its source. */
type Backup = {
  db: Db;
  repository: Repository;
  signal: AbortSignal;
  log: (line: string) => Promise<void>;
};
type LocalKind = {
  /** What the source holds, for its backup through the outline. */
  outline: (source: SourceRow, backup: Backup) => OutlineSource;
  /** Can the app reach it, and how much is there? */
  test: (source: SourceRow) => Promise<SourceTest>;
};

/** The kinds the worker backs up itself: every kind but `app`, whose agent sends its backup. */
const LOCAL: Record<Exclude<SourceKind, "app">, LocalKind> = {
  google_drive: { outline: driveOutline, test: testDrive },
  personio: { outline: personioOutline, test: testPersonio },
  s3_bucket: { outline: s3BucketOutline, test: testS3Bucket },
  github: { outline: githubOutline, test: testGithub },
  hubspot: {
    outline: (source, { db, repository, signal, log }) =>
      hubspotOutline(source, {
        signal,
        log,
        inheritCoverage: (saved) => inheritHubSpotCoverage(db, source.id, repository, signal, saved),
      }),
    test: testHubSpot,
  },
  mailerlite: { outline: mailerliteOutline, test: testMailerLite },
  gmail: { outline: gmailOutline, test: testGmail },
  notion: { outline: notionOutline, test: testNotion },
  tally: { outline: tallyOutline, test: testTally },
};

export const LOCAL_KINDS = Object.keys(LOCAL);

/** How the worker backs up and tests a source; null for an app source. */
export function localKind(source: SourceRow): LocalKind | null {
  return source.kind === "app" ? null : LOCAL[source.kind as keyof typeof LOCAL];
}
