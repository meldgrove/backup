import { isIP } from "node:net";
import { z } from "zod";
import { parseKeys } from "./core/envelope";

/**
 * Settings from the environment. Read them only through `config()`; blank
 * values count as unset. Document every variable in docs/configuration.md.
 * Everything else (sources, the target, notifications) is set up in the app.
 */
const blankToUndefined = (value: unknown) =>
  typeof value === "string" && value.trim() === "" ? undefined : value;
const optional = <T extends z.ZodType>(schema: T) => z.preprocess(blankToUndefined, schema.optional());
const withDefault = <T extends z.ZodType>(schema: T, fallback: z.input<T>) =>
  z.preprocess(blankToUndefined, schema.default(fallback as never));
const flag = (fallback: boolean) =>
  z.preprocess(
    (value) =>
      typeof value === "string" && value.trim() !== ""
        ? ["1", "true", "yes", "on"].includes(value.trim().toLowerCase())
        : undefined,
    z.boolean().default(fallback),
  );

/** Example values (.env.example): never valid where the app is in use. */
const EXAMPLE_SECRETS = new Set([
  "change-me-to-a-long-random-value",
  "development-secret-development-secret",
  "ZGV2ZWxvcG1lbnQta2V5LWRldmVsb3BtZW50LWtleSE=",
]);

function canonicalOrigin(value: string | undefined) {
  const url = value && URL.parse(value);
  if (!url || url.origin !== value || url.protocol !== "https:" || url.port) return false;
  const { hostname } = url;
  return (
    !isIP(hostname) &&
    hostname !== "localhost" &&
    !hostname.endsWith(".localhost") &&
    hostname.length <= 253 &&
    hostname.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  );
}

const schema = z
  .object({
    NODE_ENV: withDefault(z.enum(["development", "test", "production"]), "development"),
    /** Which part of the application this process runs. */
    APP_ROLE: withDefault(z.enum(["all", "web", "worker", "migrate"]), "all"),
    PORT: withDefault(z.coerce.number().int().min(1).max(65535), 3000),
    HOST: withDefault(z.string(), "0.0.0.0"),
    /** The public URL of the app, e.g. https://backup.example.org */
    HUB_ORIGIN: optional(
      z.string().refine((value) => {
        const url = URL.parse(value);
        return url?.protocol === "https:" && value === url.origin;
      }, "Use an exact HTTPS origin without a path"),
    ),
    APP_URL: withDefault(z.url(), "http://localhost:3000"),
    APP_NAME: withDefault(z.string().min(1).max(100), "Backup"),
    DATABASE_URL: z.string().min(1),
    DATABASE_POOL_SIZE: withDefault(z.coerce.number().int().min(1).max(200), 10),
    /** Longest database statement of the web app and the worker, in seconds; 0: no limit. */
    DATABASE_STATEMENT_TIMEOUT_SECONDS: withDefault(z.coerce.number().int().min(0).max(86_400), 60),
    /** Signs sessions. At least 32 characters. */
    AUTH_SECRET: z.string().min(32),
    /** Encrypts stored secrets (S3 keys, the repository password, source keys). 32 bytes, base64; several separated by commas: the first encrypts, all decrypt. */
    ENCRYPTION_KEY: z.string().min(1),
    LOG_LEVEL: withDefault(z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]), "info"),
    /**
     * Reverse proxies in front of the app that append to X-Forwarded-For:
     * `true` (one), a number of hops, or `false`/0 (use the socket address).
     */
    TRUST_PROXY: z.preprocess((value) => {
      if (typeof value !== "string" || value.trim() === "") return undefined;
      const text = value.trim().toLowerCase();
      if (["true", "yes", "on"].includes(text)) return 1;
      if (["false", "no", "off"].includes(text)) return 0;
      return text;
    }, z.coerce.number().int().min(0).max(10).default(0)),
    /** Apply database migrations when the process starts (single-container setups). */
    RUN_MIGRATIONS: flag(false),
    /** Directory with the built web app. */
    WEB_DIST_DIR: optional(z.string()),
    MIGRATIONS_DIR: optional(z.string()),
    /**
     * Local data: the outlines of sources backed up by the worker
     * (`staging/`, with their manifests in `outline/`), the downloads of a run,
     * and restic's cache (`cache/`). Keep it on a volume.
     */
    DATA_DIR: withDefault(z.string(), ".data"),
    /** The restic, rclone and git programs (the image has them on the PATH). */
    RESTIC_BINARY: withDefault(z.string(), "restic"),
    RCLONE_BINARY: withDefault(z.string(), "rclone"),
    GIT_BINARY: withDefault(z.string(), "git"),
    /** pg_dump for this app's own database (the image has version 18). */
    PG_DUMP_BINARY: withDefault(z.string(), "pg_dump"),
    /** Size of the parts in which agents send their stream, in MiB. Proxies must accept bodies this large. */
    AGENT_PART_MB: withDefault(z.coerce.number().int().min(1).max(256), 16),
    /** Seconds between an agent's polls. */
    AGENT_POLL_SECONDS: withDefault(z.coerce.number().int().min(5).max(3600), 30),
    /** The time zone of schedules, as TZ in the container (e.g. Europe/Berlin). */
    TZ: withDefault(z.string(), "UTC"),
    /** Sign-in with an OpenID Connect provider (Keycloak, Microsoft Entra ID, Google, Authentik, …). */
    OIDC_ISSUER: z.url(),
    OIDC_CLIENT_ID: z.string().min(1),
    OIDC_CLIENT_SECRET: z.string().min(1),
    /** A fresh installation can select IAM passkeys as its only sign-in provider. */
    IAM_NATIVE: withDefault(z.enum(["0", "1"]), "0").transform((value) => value === "1"),
    IAM_BUNDLED: withDefault(z.enum(["0", "1"]), "0").transform((value) => value === "1"),
    IAM_ORIGIN: optional(z.string()),
    IAM_ZITADEL_TOKEN: optional(z.string().regex(/^[a-f0-9]{64}$/)),
    OIDC_PROVIDER_NAME: withDefault(z.string().max(40), "single sign-on"),
    OIDC_SCOPES: withDefault(z.string(), "openid email profile"),
    /** The claim with a person's groups, for ADMIN_GROUPS. A dotted name reads a nested claim. */
    OIDC_GROUPS_CLAIM: withDefault(z.string().min(1).max(100), "groups"),
    /** Comma-separated groups (from OIDC_GROUPS_CLAIM) whose members are admins. */
    ADMIN_GROUPS: withDefault(z.string(), ""),
    SUPERADMIN_GROUPS: withDefault(z.string(), ""),
    /** Sessions end this many hours after sign-in; using the app does not extend them. */
    SESSION_HOURS: withDefault(z.coerce.number().int().min(1).max(720), 12),
    /**
     * The bot token of a Slack app with the scope chat:write: alerts go to
     * the Slack ID that superadmins save on the Notifications page. Off when unset.
     */
    SLACK_BOT_TOKEN: optional(z.string()),
    /** Days the audit log keeps entries; the worker deletes older ones. 0 keeps them all. */
    AUDIT_LOG_DAYS: withDefault(z.coerce.number().int().min(0).max(36_500), 730),
    /** Days the run history keeps finished runs; 0 keeps them all. */
    RUN_HISTORY_DAYS: withDefault(z.coerce.number().int().min(0).max(36_500), 180),
    /** The worker touches this file every few seconds, for container health checks. */
    WORKER_HEARTBEAT_FILE: optional(z.string()),
    /** Version of a release image, set by the release workflow; unset in images built from source. */
    APP_VERSION: optional(z.string().max(100)),
    /**
     * The Meldgrove Updater's API, for the update button of superadmins. Unlike
     * other settings, an empty value is not unset: it switches the button off.
     * compose.yaml never passes it empty (`${UPDATER_URL:-…}`).
     */
    UPDATER_URL: z.preprocess(
      (value) => (typeof value === "string" ? value.trim().replace(/\/+$/, "") : "http://updater:8080"),
      z.union([z.literal(""), z.url({ protocol: /^https?$/ })]),
    ),
    /**
     * The bearer token the app sends to the updater's API. compose.yaml gives
     * the updater the same value (API_TOKEN), and it then refuses requests
     * without it. Unset: no token.
     */
    UPDATER_TOKEN: optional(
      z
        .string()
        .regex(/^[\x21-\x7e]+$/, "Only visible ASCII characters, without spaces (openssl rand -hex 32)"),
    ),
    /** Error reports and performance data to Sentry or a compatible service; off when unset. */
    SENTRY_DSN: optional(z.url()),
    SENTRY_ENVIRONMENT: optional(z.string().max(64)),
    SENTRY_RELEASE: optional(z.string().max(200)),
    /** Share of requests and page loads traced for performance data, 0 to 1. */
    SENTRY_TRACES_SAMPLE_RATE: withDefault(z.coerce.number().min(0).max(1), 0),
  })
  .superRefine((value, ctx) => {
    if (value.IAM_BUNDLED) {
      // Check the original values too. URL validation can trim whitespace.
      const origins = [process.env.APP_URL, process.env.OIDC_ISSUER, value.IAM_ORIGIN];
      if (
        !value.IAM_NATIVE ||
        !value.IAM_ZITADEL_TOKEN ||
        !value.OIDC_CLIENT_ID.trim() ||
        !value.OIDC_CLIENT_SECRET.trim() ||
        value.IAM_ZITADEL_TOKEN === value.OIDC_CLIENT_SECRET.trim() ||
        !origins.every(canonicalOrigin) ||
        new Set(origins).size !== 3
      )
        ctx.addIssue({
          code: "custom",
          path: ["IAM_BUNDLED"],
          message: "Use IAM_NATIVE=1, a dedicated IAM_ZITADEL_TOKEN and three distinct HTTPS origins",
        });
    } else if (value.IAM_ZITADEL_TOKEN || (value.IAM_NATIVE && value.IAM_ORIGIN)) {
      const port = URL.parse(value.OIDC_ISSUER)?.port;
      const suffix = port ? ":" + port : "";
      if (
        !value.IAM_NATIVE ||
        !value.IAM_ZITADEL_TOKEN ||
        value.IAM_ZITADEL_TOKEN === value.OIDC_CLIENT_SECRET ||
        value.OIDC_ISSUER !== "https://login.localhost" + suffix ||
        value.APP_URL !== "https://backup.localhost" + suffix ||
        value.IAM_ORIGIN !== "https://iam.localhost" + suffix
      )
        ctx.addIssue({
          code: "custom",
          path: ["IAM_ZITADEL_TOKEN"],
          message: "Only for the isolated local ZITADEL pilot with IAM_NATIVE and IAM_ORIGIN",
        });
    }
    if (value.IAM_NATIVE) {
      for (const key of ["OIDC_ISSUER", "APP_URL"] as const) {
        const url = URL.parse(value[key]);
        const local =
          url &&
          value.NODE_ENV !== "production" &&
          ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
        if (
          !url ||
          url.origin !== value[key] ||
          (url.protocol !== "https:" && !(local && url.protocol === "http:"))
        )
          ctx.addIssue({
            code: "custom",
            path: [key],
            message: "Use the bare HTTPS origin without a trailing slash",
          });
      }
      if (value.ADMIN_GROUPS || value.SUPERADMIN_GROUPS || value.OIDC_GROUPS_CLAIM !== "groups")
        ctx.addIssue({
          code: "custom",
          path: ["IAM_NATIVE"],
          message:
            "Use the groups claim and remove all provider role mappings. Review each administrator with cli staff.",
        });
    }
    // A copied .env.example sets NODE_ENV=development: an https address counts too.
    const deployed = value.NODE_ENV === "production" || /^https:/i.test(value.APP_URL);
    for (const key of ["AUTH_SECRET", "ENCRYPTION_KEY"] as const) {
      if (deployed && value[key].split(",").some((item) => EXAMPLE_SECRETS.has(item.trim()))) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: "Replace the example value (openssl rand -base64 32)",
        });
      }
    }
    try {
      parseKeys(value.ENCRYPTION_KEY);
    } catch {
      ctx.addIssue({ code: "custom", path: ["ENCRYPTION_KEY"], message: "Must be 32 bytes, base64-encoded" });
    }
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: value.TZ });
    } catch {
      ctx.addIssue({ code: "custom", path: ["TZ"], message: `Not a time zone: ${value.TZ}` });
    }
  });

export type Config = z.infer<typeof schema> & {
  adminGroups: string[];
  superadminGroups: string[];
};

let cached: Config | undefined;

export function config(): Config {
  if (cached) return cached;
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((issue) => `  ${issue.path.join(".")}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid configuration:\n${problems}`);
  }
  const value = parsed.data;
  const parseGroups = (groups: string) =>
    groups
      .split(",")
      .map((group) => group.trim())
      .filter(Boolean);
  const adminGroups = parseGroups(value.ADMIN_GROUPS);
  const superadminGroups = parseGroups(value.SUPERADMIN_GROUPS);
  if (superadminGroups.some((group) => adminGroups.includes(group)))
    throw new Error("Invalid configuration: SUPERADMIN_GROUPS must be separate from ADMIN_GROUPS.");
  cached = {
    ...value,
    ...(value.IAM_NATIVE && {
      OIDC_SCOPES: value.IAM_ZITADEL_TOKEN ? "openid profile email" : "openid profile email groups",
      SESSION_HOURS: Math.min(value.SESSION_HOURS, 12),
    }),
    APP_URL: value.APP_URL.replace(/\/+$/, ""),
    adminGroups,
    superadminGroups,
  };
  return cached;
}

/** Tests only: forget the cached configuration after changing process.env. */
export function resetConfigForTests() {
  cached = undefined;
}
