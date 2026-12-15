import { describe, expect, it } from "vitest";
import {
  DEFAULT_RETENTION,
  overdueAfterMs,
  retentionOf,
  retentionSchema,
  scheduleCron,
} from "@backup/shared/api/schedule";
import { nextRunAfter, sourceProblem, sourceStatus } from "./schedule";

describe("schedules", () => {
  it("turns schedules into cron expressions", () => {
    expect(scheduleCron({ type: "hourly", every: 1, minute: 5 })).toBe("5 * * * *");
    expect(scheduleCron({ type: "hourly", every: 6, minute: 0 })).toBe("0 */6 * * *");
    expect(scheduleCron({ type: "daily", time: "02:30" })).toBe("30 2 * * *");
    expect(scheduleCron({ type: "weekly", day: 0, time: "23:05" })).toBe("5 23 * * 0");
  });

  it("plans in the server's time zone, also across daylight saving time", () => {
    const daily = { type: "daily" as const, time: "02:30" };
    expect(nextRunAfter(daily, new Date("2026-11-20T10:00:00Z"), "Europe/Berlin").toISOString()).toBe(
      "2026-11-21T01:30:00.000Z",
    );
    // Summer time in Berlin is UTC+2.
    expect(nextRunAfter(daily, new Date("2026-07-01T10:00:00Z"), "Europe/Berlin").toISOString()).toBe(
      "2026-07-02T00:30:00.000Z",
    );
    expect(
      nextRunAfter(
        { type: "weekly", day: 1, time: "04:00" },
        new Date("2026-11-20T10:00:00Z"),
        "UTC",
      ).toISOString(),
    ).toBe("2026-11-23T04:00:00.000Z");
  });

  it("derives a source's status", () => {
    const schedule = { type: "daily" as const, time: "02:00" };
    const now = new Date("2026-11-20T12:00:00Z");
    const base = { enabled: true, schedule, createdAt: new Date("2026-11-01T00:00:00Z"), now };
    const recent = new Date("2026-11-20T02:05:00Z");
    expect(
      sourceStatus({ ...base, lastSuccessAt: recent, active: null, lastFinished: { status: "succeeded" } }),
    ).toBe("ok");
    expect(
      sourceStatus({ ...base, lastSuccessAt: recent, active: null, lastFinished: { status: "warning" } }),
    ).toBe("warning");
    expect(
      sourceStatus({ ...base, lastSuccessAt: recent, active: null, lastFinished: { status: "failed" } }),
    ).toBe("failed");
    expect(
      sourceStatus({ ...base, lastSuccessAt: recent, active: { status: "running" }, lastFinished: null }),
    ).toBe("running");
    expect(
      sourceStatus({ ...base, enabled: false, lastSuccessAt: recent, active: null, lastFinished: null }),
    ).toBe("paused");
    const old = new Date(now.getTime() - overdueAfterMs(schedule) - 1000);
    expect(
      sourceStatus({ ...base, lastSuccessAt: old, active: null, lastFinished: { status: "succeeded" } }),
    ).toBe("overdue");
    expect(
      sourceStatus({
        ...base,
        createdAt: new Date("2026-11-20T11:00:00Z"),
        lastSuccessAt: null,
        active: null,
        lastFinished: null,
      }),
    ).toBe("never");
    expect(sourceStatus({ ...base, lastSuccessAt: null, active: null, lastFinished: null })).toBe("overdue");
  });

  it("finds a problem that a queued or running backup does not hide", () => {
    const schedule = { type: "daily" as const, time: "02:00" };
    const now = new Date("2026-11-20T12:00:00Z");
    const base = { enabled: true, schedule, createdAt: new Date("2026-11-01T00:00:00Z"), now };
    const old = new Date(now.getTime() - overdueAfterMs(schedule) - 1000);
    const recent = new Date("2026-11-20T02:05:00Z");
    const overdue = { ...base, lastSuccessAt: old, lastFinished: { status: "succeeded" as const } };
    expect(sourceStatus({ ...overdue, active: { status: "queued" } })).toBe("queued");
    expect(sourceProblem(overdue)).toBe("overdue");
    const failed = { ...base, lastSuccessAt: recent, lastFinished: { status: "failed" as const } };
    expect(sourceStatus({ ...failed, active: { status: "running" } })).toBe("running");
    expect(sourceProblem(failed)).toBe("failed");
    expect(sourceProblem({ ...base, lastSuccessAt: recent, lastFinished: { status: "warning" } })).toBeNull();
    expect(sourceProblem({ ...overdue, enabled: false })).toBeNull();
  });

  it("reads a retention without the last and hourly counts as keeping 0 of them", () => {
    const earlier = { daily: 14, weekly: 8, monthly: 12, yearly: 0 };
    expect(retentionSchema.parse(earlier)).toEqual(DEFAULT_RETENTION);
    expect(retentionOf(earlier)).toEqual(DEFAULT_RETENTION);
    const custom = { last: 5, hourly: 24, daily: 7, weekly: 0, monthly: 0, yearly: 0 };
    expect(retentionOf(custom)).toEqual(custom);
  });

  it("keeps at least one snapshot, counting the last and hourly ones", () => {
    const none = { last: 0, hourly: 0, daily: 0, weekly: 0, monthly: 0, yearly: 0 };
    expect(retentionSchema.safeParse(none).success).toBe(false);
    expect(retentionSchema.safeParse({ ...none, last: 3 }).success).toBe(true);
    expect(retentionSchema.safeParse({ ...none, hourly: 48 }).success).toBe(true);
    expect(retentionSchema.safeParse({ ...none, hourly: 1.5 }).success).toBe(false);
  });
});
