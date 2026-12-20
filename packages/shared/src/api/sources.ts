import { monitoringSchema, availabilitySchema, preparationSchema, deliveriesSchema } from "./monitoring";
import { z } from "zod";
import { idSchema, secretInput } from "./common";
import { runSchema } from "./runs";
import { retentionSchema, scheduleSchema } from "./schedule";
import {
  s3AccessKeyIdSchema,
  s3BucketSchema,
  s3EndpointSchema,
  s3PrefixSchema,
  s3RegionSchema,
} from "./target";

/*
 * Sources: what is backed up.
 *   app           a Meldgrove app, through its backup-agent sidecar
 *                 (database dump and volumes, one tar per snapshot)
 *   google_drive  a shared drive, folders, or all shared drives of Google
 *                 Workspace, through a service account with domain-wide
 *                 delegation (rclone)
 *   personio      people with their attributes, and their documents
 *   s3_bucket     the objects of an S3-compatible bucket (or of a folder
 *                 in it), through a read-only key (rclone)
 *   github        GitHub repositories and their wikis, each a git bundle,
 *                 through a read-only token (git)
 *   hubspot       HubSpot's CRM: records with every property, their associations,
 *                 owners, pipelines and property definitions (a service key)
 *   mailerlite    subscribers in every status, fields, groups and segment memberships
 *   gmail         the mailboxes of Google Workspace users (messages and
 *                 labels), through a service account with domain-wide delegation
 *   notion        the pages and databases a Notion integration is connected to,
 *                 with their blocks and files
 *   tally         all accessible forms, their completed submissions and uploads
 * Secrets (keys, client secrets) are write-only: the API answers with hints.
 */

export const SOURCE_KINDS = [
  "app",
  "google_drive",
  "personio",
  "s3_bucket",
  "github",
  "hubspot",
  "mailerlite",
  "gmail",
  "notion",
  "tally",
] as const;
export const sourceKindSchema = z.enum(SOURCE_KINDS);
export type SourceKind = z.infer<typeof sourceKindSchema>;

const name = z.string().trim().min(1, "Enter a name").max(100);

/* ---------- App (backup-agent) ---------- */

export const appConfigSchema = z.object({});
export type AppConfig = z.infer<typeof appConfigSchema>;

/** What the agent reported at its last poll. */
export const agentInfoSchema = z.object({
  lastSeenAt: z.string().nullable(),
  version: z.string().nullable(),
  appName: z.string().nullable(),
  appImage: z.string().nullable(),
  database: z.boolean().nullable(),
  volumes: z.array(z.string()),
  /** Names of the app's settings that a restore needs from its .env (the backups hold no values). */
  secrets: z.array(z.string()),
  /** The last characters of the token, to tell tokens apart. */
  tokenHint: z.string().nullable(),
});
export type AgentInfo = z.infer<typeof agentInfoSchema>;

/* ---------- Google service accounts (Google Drive, Gmail) ---------- */

export const serviceAccountSecretsInputSchema = z.object({
  /** The service account's JSON key. */
  serviceAccountKey: secretInput(20_000),
});

/** What the view shows of a stored service account key. */
const serviceAccountViewShape = {
  /** client_email of the stored key; null without a key. */
  serviceAccountEmail: z.string().nullable(),
  /** client_id of the stored key, for domain-wide delegation in the Admin console. */
  serviceAccountClientId: z.string().nullable(),
};

/* ---------- Files to skip (Google Drive, S3 bucket, Notion) ---------- */

/** The file types the "Skip video files" switch leaves out. */
export const VIDEO_FILE_TYPES = [
  "mp4",
  "m4v",
  "mov",
  "avi",
  "mkv",
  "webm",
  "wmv",
  "flv",
  "mpg",
  "mpeg",
  "m2v",
  "mts",
  "m2ts",
  "3gp",
  "3g2",
  "mxf",
  "ogv",
  "vob",
  "dv",
  "braw",
  "r3d",
] as const;

/** File types and folders a source skips, at most. */
export const SKIP_MAX_ENTRIES = 50;

/** A file type by its ending, lowercase without the dot: ".PSD" and "*.psd" become "psd". */
const skipFileTypeSchema = z
  .string()
  .trim()
  .toLowerCase()
  .transform((value) => value.replace(/^\*?\./, ""))
  .pipe(
    z
      .string()
      .max(20, "At most 20 characters")
      .regex(/^[\p{L}\p{N}_-]+(\.[\p{L}\p{N}_-]+)*$/u, "Enter a file type such as psd or zip"),
  );

/** A folder by its name or a path of names ("Marketing/Raw footage"); spaces around a "/" go. */
const skipFolderSchema = z
  .string()
  .transform((value) =>
    value
      .split("/")
      .map((name) => name.trim())
      .filter(Boolean)
      .join("/"),
  )
  .pipe(
    z
      .string()
      .min(1, "Enter a folder name")
      .max(500, "At most 500 characters")
      .refine((value) => value.split("/").every((name) => name !== "." && name !== ".."), {
        message: "Enter folder names separated by /",
      }),
  );

/**
 * Files a source leaves out of its backups. Names compare without regard to
 * case. A folder skips every folder of that name, wherever it is, with
 * everything in it; a path ("Marketing/Raw footage") narrows it down.
 */
export const skipSchema = z.object({
  /** Skip video files (VIDEO_FILE_TYPES). */
  videos: z.boolean().default(false),
  fileTypes: z
    .array(skipFileTypeSchema)
    .max(SKIP_MAX_ENTRIES, `At most ${SKIP_MAX_ENTRIES} file types`)
    .default([]),
  folders: z.array(skipFolderSchema).max(SKIP_MAX_ENTRIES, `At most ${SKIP_MAX_ENTRIES} folders`).default([]),
  /** Skip files larger than this, in bytes; null: files of any size. */
  largerThan: z
    .number({ error: "Enter a size, such as 2" })
    .int()
    .positive("Enter a size above 0")
    .max(Number.MAX_SAFE_INTEGER, "Enter a smaller size")
    .nullable()
    .default(null),
});
export type Skip = z.output<typeof skipSchema>;

/** Notion tells a file's size only by downloading it, and its files are in no folders. */
export const notionSkipSchema = skipSchema.pick({ videos: true, fileTypes: true });
export type NotionSkip = z.output<typeof notionSkipSchema>;

/* ---------- Google Drive ---------- */

export const driveFolderSchema = z.object({
  /** The folder's ID: the last part of its address (drive.google.com/drive/folders/<id>). */
  id: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{10,100}$/, "Paste the folder ID from its address"),
  /** The folder's name in the backup. */
  label: z.string().trim().min(1, "Enter a name").max(100),
});
export type DriveFolder = z.infer<typeof driveFolderSchema>;

export const driveScopeSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("shared_drive"),
    /** The shared drive's ID (drive.google.com/drive/folders/<id> when the drive is open). */
    driveId: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_-]{10,100}$/, "Paste the shared drive's ID from its address"),
  }),
  z.object({
    type: z.literal("folders"),
    folders: z.array(driveFolderSchema).min(1, "Add at least one folder").max(50),
  }),
  /** Every shared drive the user is a member of, each in its own folder; new ones join by themselves. */
  z.object({ type: z.literal("all_shared_drives") }),
]);
export type DriveScope = z.infer<typeof driveScopeSchema>;

export const driveConfigSchema = z.object({
  /** The Workspace user the service account acts as; must see the drive or folders. */
  subject: z.email("Enter the email address of a Workspace user"),
  scope: driveScopeSchema,
  skip: skipSchema.prefault({}),
});
export type DriveConfig = z.infer<typeof driveConfigSchema>;

export const driveConfigViewSchema = driveConfigSchema.extend(serviceAccountViewShape);

/* ---------- Gmail ---------- */

/** The scope the service account needs for Gmail (domain-wide delegation): read-only. */
export const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

/** Mailboxes per Gmail source, at most. */
export const GMAIL_MAX_USERS = 100;

const workspaceAddress = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email("Enter the email address of a Workspace user"));

export const gmailConfigSchema = z.object({
  /** The Workspace users whose mailboxes are backed up: lowercase, each once. */
  users: z
    .array(workspaceAddress)
    .min(1, "Add at least one address")
    .max(GMAIL_MAX_USERS, `At most ${GMAIL_MAX_USERS} addresses`)
    .check((ctx) => {
      ctx.value.forEach((user, index) => {
        if (ctx.value.indexOf(user) !== index) {
          ctx.issues.push({ code: "custom", message: "Listed twice", input: user, path: [index] });
        }
      });
    }),
});
export type GmailConfig = z.output<typeof gmailConfigSchema>;

export const gmailConfigViewSchema = gmailConfigSchema.extend(serviceAccountViewShape);

/* ---------- Personio ---------- */

export const personioConfigSchema = z.object({
  /** API base URL; https://api.personio.de unless Personio says otherwise. */
  baseUrl: z.url({ protocol: /^https$/, message: "Enter an https URL" }).default("https://api.personio.de"),
  clientId: z.string().trim().min(1, "Enter the client ID").max(200),
  /** Also export each person's documents (Personio's document API, in beta). */
  documents: z.boolean().default(true),
});
export type PersonioConfig = z.infer<typeof personioConfigSchema>;

export const personioSecretsInputSchema = z.object({ clientSecret: secretInput(500) });

export const personioConfigViewSchema = personioConfigSchema.extend({
  clientSecretHint: z.string().nullable(),
});

/* ---------- S3 bucket ---------- */

export const s3BucketConfigSchema = z.object({
  endpoint: s3EndpointSchema,
  region: s3RegionSchema,
  bucket: s3BucketSchema,
  /** Only this folder of the bucket; empty: the whole bucket. */
  prefix: s3PrefixSchema,
  accessKeyId: s3AccessKeyIdSchema,
  skip: skipSchema.prefault({}),
});
export type S3BucketConfig = z.infer<typeof s3BucketConfigSchema>;

export const s3BucketSecretsInputSchema = z.object({ secretAccessKey: secretInput(500) });

export const s3BucketConfigViewSchema = s3BucketConfigSchema.extend({
  secretAccessKeyHint: z.string().nullable(),
});

/* ---------- GitHub ---------- */

/**
 * A repository as owner/name: the account of letters, digits and hyphens, the
 * name of letters, digits, ".", "-" and "_". A pasted address
 * (https://github.com/owner/name.git) becomes owner/name.
 */
export const GITHUB_REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;

export const githubRepositorySchema = z.preprocess(
  (value) =>
    typeof value === "string"
      ? value
          .trim()
          .replace(/^https:\/\/github\.com\//i, "")
          .replace(/\/+$/, "")
          .replace(/\.git$/i, "")
      : value,
  z.string().regex(GITHUB_REPOSITORY, {
    error: (issue) => `${String(issue.input).slice(0, 150)}: use owner/name, e.g. acme/website`,
  }),
);

/**
 * An organization by its name; its address (https://github.com/acme, or a page of it under
 * https://github.com/orgs/acme/) becomes acme. A repository's is refused: it is not the organization.
 */
export const GITHUB_ORGANIZATION = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;

export const githubOrganizationSchema = z.preprocess(
  (value) =>
    typeof value === "string"
      ? value
          .trim()
          .replace(/^https:\/\/github\.com\/orgs\/([^/]+)(\/.*)?$/i, "$1")
          .replace(/^https:\/\/github\.com\/([^/]+)\/?$/i, "$1")
      : value,
  z.string().regex(GITHUB_ORGANIZATION, {
    error: (issue) =>
      String(issue.input).includes("/")
        ? "Enter only the organization, e.g. acme. For single repositories, choose Selected repositories."
        : "Enter the organization's name as in its address, e.g. acme",
  }),
);

export const githubConfigSchema = z
  .object({
    /** Every repository of this organization that is not archived, when set; then `repositories` is empty. */
    organization: githubOrganizationSchema.nullable().default(null),
    /** owner/name of each repository; the same one twice (in any case) counts once. */
    repositories: z
      .array(githubRepositorySchema)
      .max(200, "At most 200 repositories")
      .default([])
      .transform((list) => {
        const seen = new Set<string>();
        return list.filter((repository) => {
          const key = repository.toLowerCase();
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      }),
  })
  .superRefine((value, context) => {
    if (value.organization === null && value.repositories.length === 0) {
      context.addIssue({ code: "custom", path: ["repositories"], message: "Add at least one repository" });
    }
  })
  .transform((value) => (value.organization === null ? value : { ...value, repositories: [] }));
export type GithubConfig = z.infer<typeof githubConfigSchema>;

/** A fine-grained token with read access to Contents and Metadata, or a classic one with `repo`. */
export const githubSecretsInputSchema = z.object({ token: secretInput(500) });

export const githubConfigViewSchema = z.object({
  organization: z.string().nullable(),
  repositories: z.array(z.string()),
  tokenHint: z.string().nullable(),
});

/* ---------- HubSpot ---------- */

/** New sources start with CRM records only. Omitted choices on an edit stay unchanged. */
export const hubspotConfigSchema = z.object({
  segments: z.boolean().optional(),
  marketingEvents: z.boolean().optional(),
});
export type HubSpotConfig = z.infer<typeof hubspotConfigSchema>;

/** A service key (or a legacy private app's token) with read scopes. */
export const hubspotSecretsInputSchema = z.object({ accessToken: secretInput(500) });

export const hubspotConfigViewSchema = hubspotConfigSchema.extend({
  accessTokenHint: z.string().nullable(),
});

/* ---------- MailerLite ---------- */

/** The API token selects the account. */
export const mailerliteConfigSchema = z.object({});
export const mailerliteSecretsInputSchema = z.object({ accessToken: secretInput(4096) });
export const mailerliteConfigViewSchema = mailerliteConfigSchema.extend({
  accessTokenHint: z.string().nullable(),
});

/* ---------- Notion ---------- */

/**
 * Notion's API has no choice of teamspaces: the integration sees the pages
 * it is connected to, and their children. Only the files Notion hosts can be
 * skipped, by type.
 */
export const notionConfigSchema = z.object({ skip: notionSkipSchema.prefault({}) });
export type NotionConfig = z.infer<typeof notionConfigSchema>;

/** The internal integration's secret (ntn_…), with read access to content only. */
export const notionSecretsInputSchema = z.object({ token: secretInput(500) });

export const notionConfigViewSchema = notionConfigSchema.extend({ tokenHint: z.string().nullable() });

/* ---------- Tally Forms ---------- */

export const tallyConfigSchema = z.object({});
export const tallySecretsInputSchema = z.object({ apiKey: secretInput(500) });
export const tallyConfigViewSchema = tallyConfigSchema.extend({ apiKeyHint: z.string().nullable() });

/* ---------- Sources ---------- */

/**
 * ok; warning: the last backup skipped something; failed: the last backup
 * failed; overdue: no successful backup for 1.5 intervals; running; queued:
 * planned (app sources: waiting for the agent); never: no backup yet;
 * paused: switched off.
 */
export const sourceStatusSchema = z.enum([
  "ok",
  "warning",
  "failed",
  "overdue",
  "running",
  "queued",
  "never",
  "paused",
]);
export type SourceStatus = z.infer<typeof sourceStatusSchema>;

export const snapshotSummarySchema = z.object({
  id: z.string(),
  time: z.string(),
  /** Bytes the snapshot holds (before deduplication). */
  bytes: z.number().nullable(),
  files: z.number().nullable(),
});
export type SnapshotSummary = z.infer<typeof snapshotSummarySchema>;

const sourceBase = {
  monitoring: monitoringSchema.optional(),
  availability: availabilitySchema.optional(),
  monitoringOverdue: z.boolean().optional(),
  preparation: preparationSchema.optional(),
  deliveries: deliveriesSchema.optional(),
  hasPreparationToken: z.boolean().optional(),
  id: idSchema,
  name: z.string(),
  enabled: z.boolean(),
  schedule: scheduleSchema,
  retention: retentionSchema,
  status: sourceStatusSchema,
  lastRun: runSchema.nullable(),
  /** The last backup result, even while a retry is active or after one was cancelled. */
  lastFinishedRun: runSchema.pick({ id: true, status: true, error: true, warnings: true }).nullable(),
  lastSuccessAt: z.string().nullable(),
  /** The last successful run's snapshot. */
  lastSnapshot: snapshotSummarySchema.nullable(),
  nextRunAt: z.string().nullable(),
  createdAt: z.string(),
};

export const sourceSchema = z.discriminatedUnion("kind", [
  z.object({ ...sourceBase, kind: z.literal("app"), config: appConfigSchema, agent: agentInfoSchema }),
  z.object({
    ...sourceBase,
    kind: z.literal("google_drive"),
    config: driveConfigViewSchema,
    agent: z.null(),
  }),
  z.object({ ...sourceBase, kind: z.literal("personio"), config: personioConfigViewSchema, agent: z.null() }),
  z.object({
    ...sourceBase,
    kind: z.literal("s3_bucket"),
    config: s3BucketConfigViewSchema,
    agent: z.null(),
  }),
  z.object({ ...sourceBase, kind: z.literal("github"), config: githubConfigViewSchema, agent: z.null() }),
  z.object({ ...sourceBase, kind: z.literal("hubspot"), config: hubspotConfigViewSchema, agent: z.null() }),
  z.object({
    ...sourceBase,
    kind: z.literal("mailerlite"),
    config: mailerliteConfigViewSchema,
    agent: z.null(),
  }),
  z.object({ ...sourceBase, kind: z.literal("gmail"), config: gmailConfigViewSchema, agent: z.null() }),
  z.object({ ...sourceBase, kind: z.literal("notion"), config: notionConfigViewSchema, agent: z.null() }),
  z.object({ ...sourceBase, kind: z.literal("tally"), config: tallyConfigViewSchema, agent: z.null() }),
]);
export type Source = z.infer<typeof sourceSchema>;

/** Admins can operate backups without seeing connection settings or credential hints. */
export const sourceReadSchema = z.union([
  sourceSchema,
  z.object({ ...sourceBase, kind: sourceKindSchema, config: z.null(), agent: z.null() }),
]);
export type SourceRead = z.infer<typeof sourceReadSchema>;
export const sourceListSchema = z.object({ items: z.array(sourceReadSchema) });
export type SourceList = z.infer<typeof sourceListSchema>;

const inputBase = {
  /** Omit to keep existing choices, null to reset. */
  monitoring: monitoringSchema.nullish(),
  name,
  enabled: z.boolean().default(true),
  schedule: scheduleSchema,
  retention: retentionSchema,
};

/** Create (POST /sources) and change (PUT /sources/:id; the kind cannot change). */
export const sourceInputSchema = z.discriminatedUnion("kind", [
  z.object({ ...inputBase, kind: z.literal("app"), config: appConfigSchema.default({}) }),
  z.object({
    ...inputBase,
    kind: z.literal("google_drive"),
    config: driveConfigSchema,
    secrets: serviceAccountSecretsInputSchema.default({}),
  }),
  z.object({
    ...inputBase,
    kind: z.literal("personio"),
    config: personioConfigSchema,
    secrets: personioSecretsInputSchema.default({}),
  }),
  z.object({
    ...inputBase,
    kind: z.literal("s3_bucket"),
    config: s3BucketConfigSchema,
    secrets: s3BucketSecretsInputSchema.default({}),
  }),
  z.object({
    ...inputBase,
    kind: z.literal("github"),
    config: githubConfigSchema,
    secrets: githubSecretsInputSchema.default({}),
  }),
  z.object({
    ...inputBase,
    kind: z.literal("hubspot"),
    config: hubspotConfigSchema.default({}),
    secrets: hubspotSecretsInputSchema.default({}),
  }),
  z.object({
    ...inputBase,
    kind: z.literal("mailerlite"),
    config: mailerliteConfigSchema.default({}),
    secrets: mailerliteSecretsInputSchema.default({}),
  }),
  z.object({
    ...inputBase,
    kind: z.literal("gmail"),
    config: gmailConfigSchema,
    secrets: serviceAccountSecretsInputSchema.default({}),
  }),
  z.object({
    ...inputBase,
    kind: z.literal("notion"),
    config: notionConfigSchema.prefault({}),
    secrets: notionSecretsInputSchema.default({}),
  }),
  z.object({
    ...inputBase,
    kind: z.literal("tally"),
    config: tallyConfigSchema.default({}),
    secrets: tallySecretsInputSchema.default({}),
  }),
]);
export type SourceInput = z.input<typeof sourceInputSchema>;
export type ParsedSourceInput = z.output<typeof sourceInputSchema>;

/** POST /sources answers with the source and, for an app source, its agent token (shown once). */
export const sourceCreatedSchema = z.object({ source: sourceSchema, token: z.string().nullable() });
export type SourceCreated = z.infer<typeof sourceCreatedSchema>;

/** POST /sources/:id/token: a new agent token; the old one stops working. */
export const agentTokenSchema = z.object({ token: z.string() });
export type AgentToken = z.infer<typeof agentTokenSchema>;

/** POST /sources/:id/test: can the app reach the source, and how much is there? */
export const sourceTestSchema = z.object({
  ok: z.boolean(),
  message: z.string(),
  /** Items found (files, objects, people), when counted. */
  items: z.number().nullable(),
  /** Their size in bytes, when known. */
  bytes: z.number().nullable(),
  /** Free space in the data volume for downloads (Google Drive, S3 bucket, GitHub, Gmail), in bytes. */
  freeBytes: z.number().nullable(),
  /**
   * Files the source's settings skip, left out of `items` and `bytes`; only
   * when it has such settings and could count (Google Drive, S3 bucket).
   */
  skipped: z.object({ items: z.number(), bytes: z.number() }).optional(),
});
export type SourceTest = z.infer<typeof sourceTestSchema>;

/** DELETE /sources/:id?snapshots=keep|forget */
export const sourceDeleteQuerySchema = z.object({
  snapshots: z.enum(["keep", "forget"]).default("keep"),
});

export const snapshotListSchema = z.object({ items: z.array(snapshotSummarySchema) });
export type SnapshotList = z.infer<typeof snapshotListSchema>;

/** A restic snapshot ID: 8 (short) or 64 hex characters. */
export const SNAPSHOT_ID = /^([0-9a-f]{8}|[0-9a-f]{64})$/;

export const SOURCE_KIND_LABELS: Record<SourceKind, string> = {
  app: "Meldgrove app",
  google_drive: "Google Drive",
  personio: "Personio",
  s3_bucket: "S3 bucket",
  github: "GitHub",
  hubspot: "HubSpot",
  mailerlite: "MailerLite",
  gmail: "Gmail",
  notion: "Notion",
  tally: "Tally Forms",
};
