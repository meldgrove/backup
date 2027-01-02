import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { every } from "./index";

describe("a repeating job", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("repeats at its pace, and waits at least 15 seconds after a failure", async () => {
    let fails = false;
    const job = vi.fn(async () => {
      if (fails) throw new Error("the database is down");
    });
    const second = { name: "test", minutes: 1 / 60, firstDelayMs: 0, maxRunMinutes: 1 };
    const scheduled = every(second, job);
    await vi.advanceTimersByTimeAsync(3_500);
    expect(job).toHaveBeenCalledTimes(4);
    fails = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(job).toHaveBeenCalledTimes(5);
    await vi.advanceTimersByTimeAsync(14_000);
    expect(job).toHaveBeenCalledTimes(5);
    fails = false;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(job).toHaveBeenCalledTimes(8);
    await scheduled.stop();
  });

  it("also waits after a slow failure of a job with a fixed rate", async () => {
    const job = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 70_000));
      throw new Error("timed out");
    });
    const minute = { name: "test", minutes: 1, firstDelayMs: 0, maxRunMinutes: 2, fixedRate: true };
    const scheduled = every(minute, job);
    await vi.advanceTimersByTimeAsync(84_000);
    expect(job).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(job).toHaveBeenCalledTimes(2);
    const stopped = scheduled.stop();
    await vi.advanceTimersByTimeAsync(70_000);
    await stopped;
  });
});
