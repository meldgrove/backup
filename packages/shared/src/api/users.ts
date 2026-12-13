import { z } from "zod";
import { idSchema, pageQuerySchema } from "./common";

/**
 * Admins and superadmins can sign in. Both have isAdmin, and only
 * explicitly designated superadmins have isSuperadmin.
 */
export const meSchema = z.object({
  id: idSchema,
  email: z.string(),
  name: z.string(),
  image: z.string().nullable(),
  isAdmin: z.boolean(),
  isSuperadmin: z.boolean(),
});
export type Me = z.infer<typeof meSchema>;

/** Public: what the sign-in page shows. */
export const authConfigSchema = z.object({
  appName: z.string(),
  providerName: z.string(),
});
export type AuthConfig = z.infer<typeof authConfigSchema>;

export const auditEntrySchema = z.object({
  id: idSchema,
  createdAt: z.string(),
  actorEmail: z.string().nullable(),
  action: z.string(),
  entityType: z.string(),
  entityId: z.string().nullable(),
  /** Short description, e.g. 'Downloaded a snapshot of Handbook'. Never contains secrets. */
  summary: z.string(),
});
export type AuditEntry = z.infer<typeof auditEntrySchema>;
export const auditListQuerySchema = pageQuerySchema;
export const auditListSchema = z.object({ items: z.array(auditEntrySchema), total: z.number().int() });
export type AuditList = z.infer<typeof auditListSchema>;
