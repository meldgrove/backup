import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DbOrTx } from "../db/client";
import { applyRetention } from "./maintenance";

const calls = vi.hoisted(() => ({
  noted: [] as number[],
  forgotten: [] as number[],
  expired: [] as string[],
}));
vi.mock("./listed-snapshots", () => ({
  noteForgotten: async (_db: unknown, _url: string, ids: string[]) => void calls.noted.push(ids.length),
}));
vi.mock("../restic/restic", async (original) => ({
  ...(await original<object>()),
  expiredSnapshots: async () => calls.expired,
  forgetSnapshots: async (_repository: unknown, ids: string[]) => {
    // Every snapshot of this process is noted by now, and none of a later one.
    expect(calls.noted).toHaveLength(calls.forgotten.length + 1);
    calls.forgotten.push(ids.length);
    if (calls.forgotten.length === 1) throw new Error("The bucket refused");
  },
}));

const repository = { url: "s3:x/y", accessKeyId: "", secretAccessKey: "", region: "", password: "" };
const retention = { daily: 1, weekly: 0, monthly: 0, yearly: 0 };

describe("retention", () => {
  beforeEach(() => Object.assign(calls, { noted: [], forgotten: [] }));

  it("notes only the snapshots it forgets next, and goes on after a failure", async () => {
    calls.expired = Array.from({ length: 230 }, (_, index) => `id-${index}`);
    const problems = await applyRetention(
      {} as DbOrTx,
      repository,
      [
        { tag: "source:a", name: "A", retention },
        { tag: "source:b", name: "B", retention },
      ],
      [{ tags: ["source:a", "a note"] }, { tags: ["source:b"] }],
    );
    expect(calls).toMatchObject({ noted: [100, 100, 30], forgotten: [100, 100, 30] });
    expect(problems).toEqual(["Retention of A, B: The bucket refused"]);
  });
});
