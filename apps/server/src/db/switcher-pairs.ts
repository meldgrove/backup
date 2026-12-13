import { pgTable, text, timestamp } from "drizzle-orm/pg-core";

// Installation links survive sign-out. An expiring offer is separate from the active link.
export const switcherPairs = pgTable("switcher_pairs", {
  id: text("id").primaryKey(),
  origin: text("origin").notNull(),
  peer: text("peer").notNull(),
  issuer: text("issuer").notNull(),
  proof: text("proof").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
});
