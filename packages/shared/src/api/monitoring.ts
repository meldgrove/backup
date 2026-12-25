import { z } from "zod";
import { timeOfDaySchema } from "./common";

/** Only public, credential-free endpoints. The worker also checks the actual destination at connect time. */
export const healthUrlSchema = z
  .string()
  .trim()
  .max(1024)
  .refine((value) => {
    const url = URL.parse(value);
    return (
      url?.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      !/[?#\\]/.test(value) &&
      z.regexes.domain.test(url.hostname) &&
      !/^[\d.]+$/.test(url.hostname) &&
      !url.hostname.endsWith(".localhost")
    );
  }, "Use a public HTTPS address without credentials, a custom port, query or fragment");

export const monitoringSchema = z.object({
  healthUrl: healthUrlSchema.nullable(),
  preparationBy: timeOfDaySchema.nullable(),
  severity: z.enum(["normal", "critical"]),
});
export type Monitoring = z.infer<typeof monitoringSchema>;

export const preparationEventSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("started") }),
  z.strictObject({ status: z.enum(["failed", "succeeded"]), runId: z.uuid() }),
]);
export type PreparationEvent = z.infer<typeof preparationEventSchema>;
export const preparationReceiptSchema = z.object({ runId: z.uuid() });
export type PreparationReceipt = z.infer<typeof preparationReceiptSchema>;

export const availabilitySchema = z.object({
  at: z.string(),
  failures: z.number(),
  message: z.string().nullable(),
});
export type Availability = z.infer<typeof availabilitySchema>;

export const preparationSchema = z.object({
  status: z.enum(["waiting", "running", "failed", "overdue", "succeeded"]),
  at: z.string().nullable(),
  deadline: z.string(),
  problem: z.enum(["failed", "overdue"]).nullable(),
});
export type Preparation = z.infer<typeof preparationSchema>;

export const checks = ["availability", "sampling", "preparation", "backup", "warnings"] as const;
export type Check = (typeof checks)[number];
const deliverySchema = z.object({
  at: z.string(),
  status: z.enum(["sent", "failed", "off"]),
  /** A failed reminder does not undo a successful first notification. */
  sent: z.boolean(),
});
export const alertSchema = z.object({
  problem: z.enum(["unavailable", "failed", "overdue", "lasting"]).nullable(),
  /** The kinds of warning a `lasting` alert told about. */
  about: z.array(z.string()).optional(),
  email: deliverySchema,
  slack: deliverySchema,
});
export type SourceAlert = z.infer<typeof alertSchema>;
export const deliveriesSchema = z.partialRecord(z.enum(checks), alertSchema);
export type Deliveries = z.infer<typeof deliveriesSchema>;
