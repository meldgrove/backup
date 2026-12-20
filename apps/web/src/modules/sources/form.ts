import { secretPayload, initialSecret, type SecretValue } from "@meldgrove/ui/secret-field";
import {
  DEFAULT_RETENTION,
  DEFAULT_SCHEDULE,
  type HOURLY_STEPS,
  type Retention,
  type Schedule,
} from "@backup/shared/api/schedule";
import type { DriveScope, Skip, Source, SourceInput, SourceKind } from "@backup/shared/api/sources";

/*
 * The source form's values (text fields stay strings) and the API input
 * they become. Pure, so the form and the Pause/Resume button share it.
 */

export type HourlyStep = (typeof HOURLY_STEPS)[number];
export type FolderRow = { key: number; id: string; label: string };

/** The units of the size limit, as the app shows sizes (1 KB = 1,024 bytes). */
export const SIZE_UNITS = { MB: 1024 ** 2, GB: 1024 ** 3 } as const;
export type SizeUnit = keyof typeof SIZE_UNITS;

export type SourceFormValues = {
  name: string;
  healthUrl: string;
  preparationBy: string;
  critical: boolean;
  enabled: boolean;
  scheduleType: Schedule["type"];
  every: HourlyStep;
  minute: string;
  /** HH:MM, for daily and weekly. */
  time: string;
  day: number;
  retention: Record<keyof Retention, string>;
  // Google Drive
  subject: string;
  scopeType: DriveScope["type"];
  driveId: string;
  folders: FolderRow[];
  // Google Drive and Gmail
  serviceAccountKey: string;
  // Gmail: the addresses, one per line
  users: string;
  // Personio
  baseUrl: string;
  clientId: string;
  documents: boolean;
  clientSecret: SecretValue;
  // S3 bucket
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  secretAccessKey: SecretValue;
  // GitHub
  /** Every active repository of an organization, or the ones listed. */
  githubScope: "organization" | "repositories";
  organization: string;
  /** One owner/name per line. */
  repositories: string;
  token: SecretValue;
  // HubSpot and MailerLite
  accessToken: SecretValue;
  // An older HubSpot source can inherit either choice from its last backup.
  segments: boolean | undefined;
  marketingEvents: boolean | undefined;
  // Tally Forms
  apiKey: SecretValue;
  // Notion
  notionToken: SecretValue;
  // Files to skip (Google Drive, S3 bucket; Notion: videos and file types)
  skipVideos: boolean;
  /** File types, separated by commas. */
  skipFileTypes: string;
  /** Folders, one per line. */
  skipFolders: string;
  /** The size limit in `skipUnit`; blank: none. */
  skipLargerThan: string;
  skipUnit: SizeUnit;
};

/** The retention fields, in the form's order. */
export const RETENTION_KEYS = ["last", "hourly", "daily", "weekly", "monthly", "yearly"] as const;
export const DEFAULT_PERSONIO_URL = "https://api.personio.de";

let folderKey = 0;
export function folderRow(id = "", label = ""): FolderRow {
  folderKey += 1;
  return { key: folderKey, id, label };
}

function retentionStrings(retention: Retention): Record<keyof Retention, string> {
  return {
    last: String(retention.last),
    hourly: String(retention.hourly),
    daily: String(retention.daily),
    weekly: String(retention.weekly),
    monthly: String(retention.monthly),
    yearly: String(retention.yearly),
  };
}

/** Values of a new source, or of an existing one to edit. */
export function initialValues(source?: Source): SourceFormValues {
  const schedule = source?.schedule ?? DEFAULT_SCHEDULE;
  const drive = source?.kind === "google_drive" ? source.config : null;
  const gmail = source?.kind === "gmail" ? source.config : null;
  const personio = source?.kind === "personio" ? source.config : null;
  const s3 = source?.kind === "s3_bucket" ? source.config : null;
  const github = source?.kind === "github" ? source.config : null;
  const tokenConfig = source?.kind === "hubspot" || source?.kind === "mailerlite" ? source.config : null;
  const notion = source?.kind === "notion" ? source.config : null;
  const skip = drive?.skip ?? s3?.skip ?? null;
  const limit = sizeFields(skip?.largerThan ?? null);
  return {
    name: source?.name ?? "",
    healthUrl: source?.monitoring?.healthUrl ?? "",
    preparationBy: source?.monitoring?.preparationBy ?? "",
    critical: source?.monitoring?.severity === "critical",
    enabled: source?.enabled ?? true,
    scheduleType: schedule.type,
    every: schedule.type === "hourly" ? schedule.every : 6,
    minute: schedule.type === "hourly" ? String(schedule.minute) : "0",
    time: schedule.type === "hourly" ? "02:00" : schedule.time,
    day: schedule.type === "weekly" ? schedule.day : 0,
    retention: retentionStrings(source?.retention ?? DEFAULT_RETENTION),
    subject: drive?.subject ?? "",
    scopeType: drive?.scope.type ?? "shared_drive",
    driveId: drive?.scope.type === "shared_drive" ? drive.scope.driveId : "",
    folders:
      drive?.scope.type === "folders"
        ? drive.scope.folders.map((folder) => folderRow(folder.id, folder.label))
        : [folderRow()],
    serviceAccountKey: "",
    users: gmail?.users.join("\n") ?? "",
    baseUrl: personio?.baseUrl ?? DEFAULT_PERSONIO_URL,
    clientId: personio?.clientId ?? "",
    documents: personio?.documents ?? true,
    clientSecret: initialSecret(personio?.clientSecretHint != null),
    endpoint: s3?.endpoint ?? "",
    region: s3?.region ?? "",
    bucket: s3?.bucket ?? "",
    prefix: s3?.prefix ?? "",
    accessKeyId: s3?.accessKeyId ?? "",
    secretAccessKey: initialSecret(s3?.secretAccessKeyHint != null),
    // A new source backs up an organization: the simpler choice.
    githubScope: github && github.organization === null ? "repositories" : "organization",
    organization: github?.organization ?? "",
    repositories: github?.repositories.join("\n") ?? "",
    token: initialSecret(github?.tokenHint != null),
    accessToken: initialSecret(tokenConfig?.accessTokenHint != null),
    segments: source?.kind === "hubspot" ? source.config.segments : false,
    marketingEvents: source?.kind === "hubspot" ? source.config.marketingEvents : false,
    apiKey: initialSecret(source?.kind === "tally" && source.config.apiKeyHint != null),
    notionToken: initialSecret(notion?.tokenHint != null),
    skipVideos: (skip ?? notion?.skip)?.videos ?? false,
    skipFileTypes: (skip ?? notion?.skip)?.fileTypes.join(", ") ?? "",
    skipFolders: skip?.folders.join("\n") ?? "",
    skipLargerThan: limit.value,
    skipUnit: limit.unit,
  };
}

/**
 * A size limit as the form shows it: in GB when that is at least 1 with at
 * most two decimals, otherwise in MB; saved again, it is the same limit.
 */
export function sizeFields(bytes: number | null): { value: string; unit: SizeUnit } {
  if (bytes === null) return { value: "", unit: "GB" };
  for (const unit of ["GB", "MB"] as const) {
    const value = Number((bytes / SIZE_UNITS[unit]).toFixed(2));
    if ((unit === "MB" || value >= 1) && Math.round(value * SIZE_UNITS[unit]) === bytes) {
      return { value: String(value), unit };
    }
  }
  // A size typed with more decimals: exact in MB (1 MB is a power of 2).
  return { value: String(bytes / SIZE_UNITS.MB), unit: "MB" };
}

/** The lines of a field, trimmed; blank lines left out. */
export function linesOf(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/** The addresses of a list: one per line (spaces, commas and semicolons separate them too). */
export function addressesOf(text: string): string[] {
  return text.split(/[\s,;]+/).filter(Boolean);
}

/** The file types of the field: separated by commas, semicolons or spaces. */
export function fileTypesOf(text: string): string[] {
  return text.split(/[\s,;]+/).filter(Boolean);
}

/** The files to skip, as the form has them; a size that is no number stays invalid (NaN). */
export function skipOf(values: SourceFormValues): Skip {
  const size = values.skipLargerThan.trim().replace(",", ".");
  return {
    videos: values.skipVideos,
    fileTypes: fileTypesOf(values.skipFileTypes),
    folders: linesOf(values.skipFolders),
    largerThan: size === "" ? null : Math.round(Number(size) * SIZE_UNITS[values.skipUnit]),
  };
}

/** A whole number from a field; blank is 0 for counts, anything else stays invalid (NaN). */
function count(value: string): number {
  return value.trim() === "" ? 0 : Number(value);
}

export function scheduleOf(values: SourceFormValues): Schedule {
  if (values.scheduleType === "hourly") {
    return {
      type: "hourly",
      every: values.every,
      minute: values.minute.trim() === "" ? Number.NaN : Number(values.minute),
    };
  }
  if (values.scheduleType === "daily") return { type: "daily", time: values.time };
  return { type: "weekly", day: values.day, time: values.time };
}

/** The API input of the form. Blank secrets are left out, so the stored ones stay. */
export function toSourceInput(kind: SourceKind, values: SourceFormValues): SourceInput {
  const base = {
    name: values.name,
    ...(values.healthUrl.trim() || values.preparationBy || values.critical
      ? {
          monitoring: {
            healthUrl: values.healthUrl.trim() || null,
            preparationBy: values.preparationBy || null,
            severity: values.critical ? ("critical" as const) : ("normal" as const),
          },
        }
      : {}),
    enabled: values.enabled,
    schedule: scheduleOf(values),
    retention: {
      last: count(values.retention.last),
      hourly: count(values.retention.hourly),
      daily: count(values.retention.daily),
      weekly: count(values.retention.weekly),
      monthly: count(values.retention.monthly),
      yearly: count(values.retention.yearly),
    },
  };
  if (kind === "app") return { ...base, kind, config: {} };
  if (kind === "google_drive") {
    const key = values.serviceAccountKey.trim();
    return {
      ...base,
      kind,
      config: {
        subject: values.subject,
        scope:
          values.scopeType === "shared_drive"
            ? { type: "shared_drive", driveId: values.driveId }
            : values.scopeType === "all_shared_drives"
              ? { type: "all_shared_drives" }
              : { type: "folders", folders: values.folders.map(({ id, label }) => ({ id, label })) },
        skip: skipOf(values),
      },
      secrets: key ? { serviceAccountKey: key } : {},
    };
  }
  if (kind === "gmail") {
    const key = values.serviceAccountKey.trim();
    return {
      ...base,
      kind,
      config: { users: addressesOf(values.users) },
      secrets: key ? { serviceAccountKey: key } : {},
    };
  }
  if (kind === "s3_bucket") {
    const secret = secretPayload(values.secretAccessKey);
    return {
      ...base,
      kind,
      config: {
        endpoint: values.endpoint,
        region: values.region,
        bucket: values.bucket,
        prefix: values.prefix,
        accessKeyId: values.accessKeyId,
        skip: skipOf(values),
      },
      secrets: secret ? { secretAccessKey: secret } : {},
    };
  }
  if (kind === "github") {
    const token = secretPayload(values.token);
    return {
      ...base,
      kind,
      config:
        values.githubScope === "organization"
          ? { organization: values.organization, repositories: [] }
          : { organization: null, repositories: linesOf(values.repositories) },
      secrets: token ? { token } : {},
    };
  }
  if (kind === "hubspot" || kind === "mailerlite") {
    const token = secretPayload(values.accessToken);
    const secrets = token ? { accessToken: token } : {};
    if (kind === "mailerlite") return { ...base, kind, config: {}, secrets };
    return {
      ...base,
      kind,
      config: { segments: values.segments, marketingEvents: values.marketingEvents },
      secrets,
    };
  }
  if (kind === "tally") {
    const key = secretPayload(values.apiKey);
    return { ...base, kind, config: {}, secrets: key ? { apiKey: key } : {} };
  }
  if (kind === "notion") {
    const token = secretPayload(values.notionToken);
    const { videos, fileTypes } = skipOf(values);
    return { ...base, kind, config: { skip: { videos, fileTypes } }, secrets: token ? { token } : {} };
  }
  const secret = secretPayload(values.clientSecret);
  return {
    ...base,
    kind,
    config: { baseUrl: values.baseUrl, clientId: values.clientId, documents: values.documents },
    secrets: secret ? { clientSecret: secret } : {},
  };
}

/** A source's current settings as input, without secrets (they stay stored), e.g. to pause it. */
export function sourceToInput(source: Source, changes: { enabled?: boolean } = {}): SourceInput {
  const base = {
    name: source.name,
    enabled: changes.enabled ?? source.enabled,
    schedule: source.schedule,
    retention: source.retention,
  };
  if (source.kind === "app") return { ...base, kind: "app", config: {} };
  if (source.kind === "google_drive") {
    return {
      ...base,
      kind: "google_drive",
      config: { subject: source.config.subject, scope: source.config.scope, skip: source.config.skip },
    };
  }
  if (source.kind === "gmail") return { ...base, kind: "gmail", config: { users: source.config.users } };
  if (source.kind === "s3_bucket") {
    const { endpoint, region, bucket, prefix, accessKeyId, skip } = source.config;
    return { ...base, kind: "s3_bucket", config: { endpoint, region, bucket, prefix, accessKeyId, skip } };
  }
  if (source.kind === "github") {
    const { organization, repositories } = source.config;
    return { ...base, kind: "github", config: { organization, repositories } };
  }
  if (source.kind === "hubspot") {
    const { segments, marketingEvents } = source.config;
    return { ...base, kind: "hubspot", config: { segments, marketingEvents } };
  }
  if (source.kind === "mailerlite" || source.kind === "tally")
    return { ...base, kind: source.kind, config: {} };
  if (source.kind === "notion") return { ...base, kind: "notion", config: { skip: source.config.skip } };
  return {
    ...base,
    kind: "personio",
    config: {
      baseUrl: source.config.baseUrl,
      clientId: source.config.clientId,
      documents: source.config.documents,
    },
  };
}

/** client_id and client_email of a pasted service account key, when it reads as one. */
export function readServiceAccountKey(
  text: string,
): { clientId: string | null; email: string | null } | null {
  if (!text.trim()) return null;
  try {
    const key = JSON.parse(text) as { client_id?: unknown; client_email?: unknown };
    if (typeof key !== "object" || key === null) return null;
    return {
      clientId: typeof key.client_id === "string" ? key.client_id : null,
      email: typeof key.client_email === "string" ? key.client_email : null,
    };
  } catch {
    return null;
  }
}
