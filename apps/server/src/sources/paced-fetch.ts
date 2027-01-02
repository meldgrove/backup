import { setTimeout as wait } from "node:timers/promises";

/** What a service allows, and where a client differs from the defaults. */
type Pace = {
  /** Requests start at least this far apart. */
  intervalMs: number;
  /** Tries after the first one on 429 and 5xx (default 5); without any answer, at most 4. */
  retries?: number;
  /** The longest wait a Retry-After header gets, in seconds (default 120). */
  maxWaitSeconds?: number;
  /** The wait after a 429 without Retry-After, in seconds (default: 1, 2, 4, … as after a 5xx). */
  limitWaitSeconds?: number;
  /** Stops a request and every wait at once: a run must stop within seconds, also in a long Retry-After. */
  signal?: AbortSignal;
  /** Tests pass their own. */
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};

/**
 * `fetch` for the API of a source that is asked one request at a time: it
 * keeps the pace, and tries again on 429, 5xx and network failures. Answers
 * any other response, or the last 429 or 5xx, for the caller to read; null
 * when the service gave no answer.
 */
export function pacedFetch(pace: Pace) {
  const { signal, retries = 5, maxWaitSeconds = 120, fetchImpl = fetch } = pace;
  const sleep = pace.sleep ?? ((ms: number) => wait(ms, undefined, { signal }));
  let next = 0;
  return async (url: string | URL, init: RequestInit = {}): Promise<Response | null> => {
    for (let attempt = 0; ; attempt += 1) {
      signal?.throwIfAborted();
      const early = next - Date.now();
      if (early > 0) await sleep(early);
      signal?.throwIfAborted();
      next = Date.now() + pace.intervalMs;
      const timeout = AbortSignal.timeout(120_000);
      const response = await fetchImpl(url, {
        ...init,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      }).catch(() => null);
      signal?.throwIfAborted();
      if (response && response.status !== 429 && response.status < 500) return response;
      if (attempt >= (response ? retries : Math.min(retries, 4))) return response;
      await response?.body?.cancel().catch(() => undefined);
      const asked = Number(response?.headers.get("retry-after"));
      const fallback = (response?.status === 429 && pace.limitWaitSeconds) || 2 ** attempt;
      await sleep(1000 * (asked > 0 ? Math.min(asked, maxWaitSeconds) : fallback));
    }
  };
}
