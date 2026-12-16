import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * App users. The operator assigns administrator access. The
 * authentication library reads and writes this table and the ones below;
 * property names follow its field names.
 */
export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    /** Always lowercase. */
    email: text("email").notNull().unique(),
    emailVerified: boolean("email_verified").notNull().default(false),
    image: text("image"),
    /** Checked again at every sign-in; people who are no longer admins lose their sessions. */
    isAdmin: boolean("is_admin").notNull().default(false),
    isSuperadmin: boolean("is_superadmin").notNull().default(false),
    directoryExpiresAt: timestamp("directory_expires_at", { withTimezone: true }),
    /** Fingerprint of the currently verified subject revision and groups. */
    nativeRights: text("native_rights"),
    nativeCheckedAt: timestamp("native_checked_at", { withTimezone: true }),
    /** Reviewed local assignment or a group check. Legacy email grants never authorize sign-in. */
    adminSource: text("admin_source"),
    lastSignInAt: timestamp("last_sign_in_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  () => [],
);

export type StaffPolicy = {
  issuer: string;
  clientId: string;
  mode: "local" | "groups" | "native";
  source?: "id_token" | "userinfo";
  pilot?: string;
  bundled?: { origin: string; appOrigin: string };
  maxAgeSeconds: number;
  directory: string | null;
};
export type StaffBinding = { userId: string; subject: string; role?: "admin" | "superadmin" };

export const staffRevisions = pgTable(
  "staff_revisions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    previousId: uuid("previous_id"),
    active: boolean("active").notNull().default(true),
    policy: jsonb("policy").$type<StaffPolicy>().notNull(),
    links: jsonb("links").$type<StaffBinding[]>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("staff_active")
      .on(t.active)
      .where(sql`${t.active} = true`),
  ],
);

export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    staffRevision: uuid("staff_revision"),
    oidcSid: text("oidc_sid"),
    nativeRights: text("native_rights"),
    nativeCheckedAt: timestamp("native_checked_at", { withTimezone: true }),
    authenticatedAt: timestamp("authenticated_at", { withTimezone: true }),
    nativeLogoutHint: text("native_logout_hint"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull().unique(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("idx_sessions_user").on(table.userId), index("idx_sessions_sid").on(table.oidcSid)],
);

/** Remember delivered events and ended browser sessions separately, keyed by event: or sid:. */
export const nativeLogouts = pgTable("native_logouts", {
  jti: text("jti").primaryKey(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

export const accounts = pgTable(
  "accounts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("idx_accounts_user").on(table.userId)],
);

export const verifications = pgTable(
  "verifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("idx_verifications_identifier").on(table.identifier)],
);

export const authRateLimits = pgTable("auth_rate_limits", {
  id: uuid("id").primaryKey().defaultRandom(),
  key: text("key").notNull().unique(),
  count: integer("count").notNull(),
  lastRequest: bigint("last_request", { mode: "number" }).notNull(),
});
