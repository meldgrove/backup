import { expect, it, vi } from "vitest";
import { pacedFetch } from "./paced-fetch";

const answer = (status: number, retryAfter?: string) =>
  new Response(null, { status, headers: retryAfter ? { "retry-after": retryAfter } : {} });

/** A service with these answers (null: none), and the waits between them. */
function setup(answers: (Response | null)[], pace: Partial<Parameters<typeof pacedFetch>[0]> = {}) {
  const waits: number[] = [];
  const fetchImpl = vi.fn(async () => {
    const next = answers.shift();
    if (!next) throw new TypeError("fetch failed");
    return next;
  });
  const sleep = async (ms: number) => void waits.push(ms);
  return { send: pacedFetch({ intervalMs: 0, fetchImpl, sleep, ...pace }), fetchImpl, waits };
}

it("starts requests at least the interval apart", async () => {
  const { send, waits } = setup([answer(200), answer(200)], { intervalMs: 60_000 });
  await send("https://api.example.org/a");
  expect(waits).toEqual([]);
  await send("https://api.example.org/b");
  expect(waits).toEqual([expect.closeTo(60_000, -4)]);
});

it("waits as the service asks, at most as long as allowed, and longer with every try otherwise", async () => {
  const answers = [answer(429, "7"), answer(503, "900"), answer(500), null, answer(429), answer(200)];
  const { send, waits } = setup(answers, { limitWaitSeconds: 15 });
  expect((await send("https://api.example.org/"))?.status).toBe(200);
  expect(waits).toEqual([7_000, 120_000, 4_000, 8_000, 15_000]);
});

it("hands back any other answer at once, and the last one when the service keeps refusing", async () => {
  const refused = setup([answer(403)]);
  expect((await refused.send("https://api.example.org/"))?.status).toBe(403);
  expect(refused.fetchImpl).toHaveBeenCalledTimes(1);

  const busy = setup(Array.from({ length: 9 }, () => answer(503)));
  expect((await busy.send("https://api.example.org/"))?.status).toBe(503);
  expect(busy.fetchImpl).toHaveBeenCalledTimes(6);

  const silent = setup([]);
  expect(await silent.send("https://api.example.org/")).toBeNull();
  expect(silent.fetchImpl).toHaveBeenCalledTimes(5);

  const few = setup([], { retries: 3 });
  expect(await few.send("https://api.example.org/")).toBeNull();
  expect(few.fetchImpl).toHaveBeenCalledTimes(4);
});
