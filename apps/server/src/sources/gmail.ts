import { createHash, createPrivateKey, randomBytes, sign } from "node:crypto";
import { mkdir, rename, rm, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { GMAIL_SCOPE, type GmailConfig, type SourceTest } from "@backup/shared/api/sources";
import { freeBytes, stagingDir, type FetchFailure, type OutlineItem, type OutlineSource } from "./outline";
import { parseServiceAccountKey, sourceSecret, type ServiceAccountKey, type SourceRow } from "./service";

/*
 * Gmail: the mailboxes of Workspace users, through the Gmail API. A service
 * account with domain-wide delegation (scope gmail.readonly) signs in as
 * each user (OAuth 2.0 JWT bearer grant, RS256). Each message is saved as
 * Gmail hands it out (format=raw) as an .eml file; a message never changes,
 * so its ID is its version, and the backup (outline.ts) downloads only new
 * messages. Spam and trash are left out.
 *
 * Layout of the copy:
 *   <user>/labels.json          the user's labels, each with its messages' IDs
 *   <user>/messages/<id>.eml    each message, with the time Gmail received it
 */

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API_URL = "https://gmail.googleapis.com/gmail/v1/users/me";
const PAGE_SIZE = 500;
/** Downloads of one mailbox at a time: two keep its pace while one answer is slow. */
const MAILBOX_DOWNLOADS = 2;
/**
 * Downloads at a time, of all mailboxes, each from its request until its
 * message is saved: a message of up to about 35 MB as base64 in JSON, then
 * decoded.
 */
const DOWNLOADS_IN_FLIGHT = 8;
/**
 * A mailbox's downloads start at least this far apart: 90 a minute. Gmail's
 * quota is 6,000 units a minute per user, and a download (messages.get,
 * format=raw) costs 60 units: 100 a minute, failed requests included.
 */
const RAW_INTERVAL_MS = 667;
/** Mailboxes listed or tested at a time. */
const USER_CONCURRENCY = 4;
/** Tries of a request that Gmail answered with 429, 5xx or a rate limit. */
const ATTEMPTS = 6;
/** A token is used until this long before it expires. */
const TOKEN_MARGIN_MS = 5 * 60_000;
const TIMEOUT_MS = 120_000;
/** A message can be 25 MB and more, a third more as base64. */
const RAW_TIMEOUT_MS = 300_000;
/** Labels left out of labels.json: spam and trash are not backed up; chats and categories only sort. */
const SKIPPED_LABELS = /^(SPAM|TRASH|CHAT|CATEGORY_.+)$/;
const MESSAGE_ID = /^[A-Za-z0-9_-]{1,100}$/;
const MESSAGE_PATH = /^([^/]+)\/messages\/([A-Za-z0-9_-]{1,100})\.eml$/;
const BASE64URL = /^[A-Za-z0-9_-]+={0,2}$/;

const DELEGATION_MISSING = `Google refused the service account: allow its client ID the scope ${GMAIL_SCOPE} under domain-wide delegation`;
/** Google refused the service account for one user: of another domain, or no delegation at all. */
const USER_REFUSED =
  "Google refused the service account for this user: not in the Workspace, or no delegation";
const KEY_REFUSED = "Google refused the service account key: it was deleted or is not valid";
const NOT_A_KEY = "The stored key is not a service account key";

/**
 * A refusal or failure, in plain words (never Google's own text). `scope`
 * "source": it concerns every mailbox (the key, the delegation, the
 * network); "user": one mailbox.
 */
export class GmailError extends Error {
  override name = "GmailError";
  constructor(
    message: string,
    readonly status: number | null = null,
    readonly scope: "source" | "user" = "user",
  ) {
    super(message);
  }
}

const messageOf = (error: unknown, fallback: string) =>
  error instanceof GmailError ? error.message : fallback;
const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** The signed assertion of the JWT bearer grant (RFC 7523): the service account, acting as `user`. */
export function serviceAccountAssertion(
  key: ServiceAccountKey,
  user: string,
  scope: string,
  now = Date.now(),
): string {
  const iat = Math.floor(now / 1000);
  const header = { alg: "RS256", typ: "JWT", ...(key.private_key_id ? { kid: key.private_key_id } : {}) };
  const claims = { iss: key.client_email, sub: user, scope, aud: TOKEN_URL, iat, exp: iat + 3600 };
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const input = `${encode(header)}.${encode(claims)}`;
  const signature = sign("sha256", Buffer.from(input), createPrivateKey(key.private_key));
  return `${input}.${signature.toString("base64url")}`;
}

/** Google's answer to a refused sign-in, by its error code; its description is only matched. */
function tokenError(status: number, body: { error?: unknown; error_description?: unknown } | null) {
  const code = typeof body?.error === "string" ? body.error : "";
  const description = typeof body?.error_description === "string" ? body.error_description : "";
  // Google answers unauthorized_client also for one user (of another domain): that mailbox fails.
  if (code === "unauthorized_client") return new GmailError(USER_REFUSED, status);
  if (code === "access_denied" || code === "invalid_scope") {
    return new GmailError(DELEGATION_MISSING, status, "source");
  }
  if (code === "invalid_client") return new GmailError(KEY_REFUSED, status, "source");
  if (code === "invalid_grant") {
    if (/signature/i.test(description)) return new GmailError(KEY_REFUSED, status, "source");
    if (/\b(iat|exp)\b|timeframe/i.test(description)) {
      return new GmailError("Google refused the sign-in: check the server's clock", status, "source");
    }
    if (/email|user/i.test(description)) return new GmailError("Not a user of the Workspace", status);
  }
  const named = /^[a-z_]{1,40}$/.test(code) ? ` (${code})` : "";
  return new GmailError(`Google's sign-in answered HTTP ${status}${named}`, status);
}

/** A refused API request, in plain words. */
async function apiError(response: Response, what: string): Promise<GmailError> {
  const text = await response.text().catch(() => "");
  const { status } = response;
  if (status === 403 && /SERVICE_DISABLED|accessNotConfigured/.test(text)) {
    return new GmailError(
      "Enable the Gmail API in the service account's Google Cloud project",
      status,
      "source",
    );
  }
  if (status === 403 && /insufficientPermissions|ACCESS_TOKEN_SCOPE_INSUFFICIENT/.test(text)) {
    return new GmailError(DELEGATION_MISSING, status, "source");
  }
  if (status === 400 && /failedPrecondition|FAILED_PRECONDITION/.test(text)) {
    return new GmailError("Gmail is not enabled for this user", status);
  }
  return new GmailError(`Gmail answered HTTP ${status} to ${what}`, status);
}

/** What to try again: Gmail's rate limits ("limit": 429, and 403 with a reason) and 5xx ("error"). */
async function retryable(response: Response): Promise<"limit" | "error" | null> {
  if (response.status === 429) return "limit";
  if (response.status >= 500) return "error";
  if (response.status !== 403) return null;
  const text = await response
    .clone()
    .text()
    .catch(() => "");
  return /rateLimitExceeded|userRateLimitExceeded|RATE_LIMIT_EXCEEDED/.test(text) ? "limit" : null;
}

/** Retry-After in milliseconds (seconds or a date), at most 2 minutes; null without one. */
function retryAfter(response: Response, now: number): number | null {
  const header = response.headers.get("retry-after");
  if (!header) return null;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - now;
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), 120_000) : null;
}

/**
 * Waits for `promise`, or rejects as soon as `signal` stops. The promise goes
 * on (a token request other downloads may share), its result unused.
 */
function untilStopped<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  promise.catch(() => undefined);
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

const backoff = (attempt: number) => Math.min(60_000, 1000 * 2 ** (attempt - 1)) + Math.random() * 250;

/**
 * Runs `work` for each item, `limit` at a time; with `groupOf`, `limit` at a
 * time of each group, all groups at once. After an error no new item starts,
 * and the signal given to `work` stops the running ones; the first error is
 * thrown once they are done.
 */
async function eachLimit<T>(
  items: readonly T[],
  limit: number,
  signal: AbortSignal | undefined,
  work: (item: T, signal: AbortSignal) => Promise<void>,
  groupOf: (item: T) => string = () => "",
) {
  const groups = new Map<string, { items: T[]; next: number }>();
  for (const item of items) {
    const key = groupOf(item);
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { items: [], next: 0 }));
    group.items.push(item);
  }
  const stop = new AbortController();
  const stopped = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  const errors: unknown[] = [];
  const worker = async (group: { items: T[]; next: number }) => {
    while (errors.length === 0 && group.next < group.items.length) {
      const item = group.items[group.next++]!;
      try {
        signal?.throwIfAborted();
        await work(item, stopped);
      } catch (error) {
        errors.push(error);
        stop.abort();
      }
    }
  };
  await Promise.all(
    [...groups.values()].flatMap((group) =>
      Array.from({ length: Math.min(limit, group.items.length) }, () => worker(group)),
    ),
  );
  if (errors.length > 0) throw errors[0];
}

type Token = { value: string; expiresAt: number };
/** One try of a request: Gmail's answer, or what to try again after how long. */
type Try = { response: Response } | { retry: "limit" | "error"; delay: number };
/** A request in a user's mailbox; `signal` stops it, also while it waits (instead of the run's). */
type Call = { user: string; download: boolean; signal?: AbortSignal };
/** An answer, with the release of its place among the downloads in flight (none for other requests). */
type Answer = { response: Response; release: () => void };
type Label = { id: string; name: string; type: string };

export type GmailClientOptions = {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  /** Waits before a request is tried again (tests pass one that does not wait). */
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
};

/**
 * The Gmail API as each user: a token per user, retries on 429, 5xx and rate
 * limits. Per user, downloads keep a pace under Gmail's quota, and a rate
 * limit makes every request of that user wait. At most DOWNLOADS_IN_FLIGHT
 * downloads are in flight, each until its message is saved.
 */
export class GmailClient {
  private readonly tokens = new Map<string, Promise<Token>>();
  /** Per user: when the next download may start, and until when Gmail asked to wait. */
  private readonly paces = new Map<string, { next: number; until: number }>();
  /** Downloads in flight, and those waiting for a place. */
  private inFlight = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly key: ServiceAccountKey,
    private readonly options: GmailClientOptions = {},
  ) {}

  private now() {
    return (this.options.now ?? Date.now)();
  }

  private async wait(ms: number, signal = this.options.signal) {
    if (this.options.wait) await this.options.wait(ms);
    else await sleep(ms, undefined, { signal });
  }

  private paceOf(user: string) {
    let pace = this.paces.get(user);
    if (!pace) this.paces.set(user, (pace = { next: 0, until: 0 }));
    return pace;
  }

  /** A place among the downloads in flight; its release hands it to the next waiting download. */
  private async place(): Promise<() => void> {
    if (this.inFlight < DOWNLOADS_IN_FLIGHT) this.inFlight += 1;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    return () => {
      const next = this.waiting.shift();
      if (next) next();
      else this.inFlight -= 1;
    };
  }

  /**
   * Waits while Gmail asked the user's requests to wait. A download also
   * waits for the user's pace and a place among the downloads in flight, and
   * returns the place's release.
   */
  private async turn(
    user: string,
    download: boolean,
    signal: AbortSignal | undefined,
  ): Promise<(() => void) | undefined> {
    const pace = this.paceOf(user);
    for (;;) {
      const now = this.now();
      if (pace.until > now) {
        await this.wait(pace.until - now, signal);
        continue;
      }
      if (!download) return undefined;
      // Waiting for the pace takes no place: the other mailboxes' downloads go on.
      if (pace.next > now) await this.wait(pace.next - now, signal);
      const release = await this.place();
      // The turn is taken only with the place, so downloads keep the pace also when places are
      // short; the user's other download may have taken this one meanwhile.
      const start = Math.max(this.now(), pace.next);
      pace.next = start + RAW_INTERVAL_MS;
      try {
        if (start > this.now()) await this.wait(start - this.now(), signal);
      } catch (error) {
        release();
        throw error;
      }
      if (pace.until <= this.now()) return release;
      release();
    }
  }

  /**
   * A request, tried again on network failures, 5xx and rate limits. With
   * `as`, a request of that user: a rate limit makes all of the user's
   * requests wait, and a download keeps the user's pace and returns its
   * answer with its place, which the caller releases.
   */
  private async send(url: string, init: RequestInit, timeoutMs: number, as?: Call): Promise<Answer> {
    const signal = as?.signal ?? this.options.signal;
    for (let attempt = 1; ; attempt += 1) {
      signal?.throwIfAborted();
      const release = (as ? await this.turn(as.user, as.download, signal) : undefined) ?? (() => {});
      let result: Try;
      try {
        // Stopped while it waited for its turn (another download failed the source): nothing is sent.
        signal?.throwIfAborted();
        result = await this.request(url, init, timeoutMs, attempt, as, signal);
      } catch (error) {
        release();
        throw error;
      }
      if ("response" in result) return { response: result.response, release };
      release();
      // A rate limit of the user's requests holds them all (`turn`).
      if (result.retry !== "limit" || !as) await this.wait(result.delay, signal);
    }
  }

  /** One try; a download's answer is read in full. */
  private async request(
    url: string,
    init: RequestInit,
    timeoutMs: number,
    attempt: number,
    as: Call | undefined,
    signal: AbortSignal | undefined,
  ): Promise<Try> {
    let response: Response;
    try {
      const timeout = AbortSignal.timeout(timeoutMs);
      response = await (this.options.fetchImpl ?? fetch)(url, {
        ...init,
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      if (attempt >= ATTEMPTS) throw new GmailError("Gmail is not reachable", null, "source");
      return { retry: "error", delay: backoff(attempt) };
    }
    const retry = await retryable(response);
    const delay = retry ? (retryAfter(response, this.now()) ?? backoff(attempt)) : 0;
    if (retry === "limit" && as) {
      // Shared, also after the last try: the user's other requests would only hit the limit
      // again (and count against it).
      const pace = this.paceOf(as.user);
      pace.until = Math.max(pace.until, this.now() + delay);
    }
    if (retry && attempt < ATTEMPTS) {
      await response.body?.cancel();
      return { retry, delay };
    }
    if (!as?.download) return { response };
    const { status, statusText, headers } = response;
    return { response: new Response(await response.arrayBuffer(), { status, statusText, headers }) };
  }

  /** An access token as the user, kept until shortly before it expires; a refusal is kept too. */
  async token(user: string): Promise<string> {
    const cached = this.tokens.get(user);
    if (cached) {
      const token = await cached;
      if (token.expiresAt > this.now()) return token.value;
      if (this.tokens.get(user) === cached) this.tokens.delete(user);
      return this.token(user);
    }
    const request = this.requestToken(user);
    this.tokens.set(user, request);
    request.catch((error: unknown) => {
      // A refusal stays (the user is not there); a network failure, 429 or 5xx is tried again.
      const status = error instanceof GmailError ? (error.status ?? 0) : 0;
      const refused = status >= 400 && status < 500 && status !== 429;
      if (!refused && this.tokens.get(user) === request) this.tokens.delete(user);
    });
    return (await request).value;
  }

  private async requestToken(user: string): Promise<Token> {
    let assertion: string;
    try {
      assertion = serviceAccountAssertion(this.key, user, GMAIL_SCOPE, this.now());
    } catch {
      throw new GmailError(NOT_A_KEY, null, "source");
    }
    const { response } = await this.send(
      TOKEN_URL,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
      },
      TIMEOUT_MS,
    );
    const body = (await response.json().catch(() => null)) as {
      access_token?: unknown;
      expires_in?: unknown;
      error?: unknown;
      error_description?: unknown;
    } | null;
    if (response.ok && typeof body?.access_token === "string") {
      const seconds = typeof body.expires_in === "number" ? body.expires_in : 3600;
      return { value: body.access_token, expiresAt: this.now() + seconds * 1000 - TOKEN_MARGIN_MS };
    }
    throw tokenError(response.status, body);
  }

  /** GET in the user's mailbox. */
  async get(user: string, pathAndQuery: string): Promise<Response> {
    return (await this.call(pathAndQuery, { user, download: false })).response;
  }

  /**
   * Downloads a message (format=raw): paced, with a longer timeout. The answer
   * holds a place among the downloads in flight: release it once the message
   * is saved or discarded. `signal` stops the download, also while it waits.
   */
  download(user: string, id: string, signal?: AbortSignal): Promise<Answer> {
    return this.call(`/messages/${id}?format=raw`, { user, download: true, signal });
  }

  /** A request in the user's mailbox; a token Gmail no longer takes is replaced once. */
  private async call(pathAndQuery: string, as: Call): Promise<Answer> {
    for (let attempt = 0; ; attempt += 1) {
      as.signal?.throwIfAborted();
      const token = await untilStopped(this.token(as.user), as.signal);
      const answer = await this.send(
        `${API_URL}${pathAndQuery}`,
        { headers: { authorization: `Bearer ${token}`, accept: "application/json" } },
        as.download ? RAW_TIMEOUT_MS : TIMEOUT_MS,
        as,
      );
      if (answer.response.status !== 401 || attempt > 0) return answer;
      answer.release();
      await answer.response.body?.cancel();
      this.tokens.delete(as.user);
    }
  }

  private async json(user: string, pathAndQuery: string, what: string): Promise<Record<string, unknown>> {
    const response = await this.get(user, pathAndQuery);
    if (!response.ok) throw await apiError(response, what);
    const body: unknown = await response.json().catch(() => null);
    if (!body || typeof body !== "object") throw new GmailError(`Gmail sent an unexpected answer to ${what}`);
    return body as Record<string, unknown>;
  }

  /**
   * The IDs of the user's messages without spam and trash (with the label, if
   * given), all pages. Throws on any page it cannot read in full: a short list
   * would leave messages out of the snapshot.
   */
  async messageIds(user: string, labelId?: string): Promise<string[]> {
    const what = "list messages";
    const unexpected = () => new GmailError(`Gmail sent an unexpected answer to ${what}`);
    const ids = new Set<string>();
    let pageToken: string | null = null;
    for (let page = 0; page < 100_000; page += 1) {
      const query = new URLSearchParams({ maxResults: String(PAGE_SIZE), includeSpamTrash: "false" });
      if (labelId) query.set("labelIds", labelId);
      if (pageToken) query.set("pageToken", pageToken);
      const body = await this.json(user, `/messages?${query}`, what);
      // Gmail leaves out `messages` only when there are none.
      if (body.messages === undefined && body.resultSizeEstimate !== 0) throw unexpected();
      if (body.messages !== undefined && !Array.isArray(body.messages)) throw unexpected();
      for (const message of (body.messages ?? []) as { id?: unknown }[]) {
        const id = message?.id;
        if (typeof id !== "string" || !MESSAGE_ID.test(id)) throw unexpected();
        ids.add(id);
      }
      if (body.nextPageToken === undefined) return [...ids];
      if (typeof body.nextPageToken !== "string" || body.nextPageToken === "") throw unexpected();
      pageToken = body.nextPageToken;
    }
    throw new GmailError("Gmail's list of messages did not end");
  }

  async labels(user: string): Promise<Label[]> {
    const body = await this.json(user, "/labels", "list labels");
    if (!Array.isArray(body.labels)) throw new GmailError("Gmail sent an unexpected answer to list labels");
    return (body.labels as Record<string, unknown>[])
      .filter((label) => typeof label?.id === "string")
      .map((label) => ({
        id: String(label.id),
        name: typeof label.name === "string" ? label.name : String(label.id),
        type: typeof label.type === "string" ? label.type : "user",
      }));
  }

  /** The number of messages in the user's mailbox. */
  async messagesTotal(user: string): Promise<number> {
    const body = await this.json(user, "/profile", "read the mailbox");
    if (typeof body.messagesTotal !== "number") {
      throw new GmailError("Gmail sent an unexpected answer to read the mailbox");
    }
    return body.messagesTotal;
  }
}

/** labels.json: each label with its messages' IDs, sorted, so that it changes only with the labels. */
export function labelsFile(labels: (Label & { messageIds: string[] })[]): string {
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return JSON.stringify(
    {
      labels: [...labels]
        .sort((a, b) => order(a.id, b.id))
        .map(({ id, name, type, messageIds }) => ({
          id,
          name,
          type,
          messageIds: [...new Set(messageIds)].sort(order),
        })),
    },
    null,
    2,
  );
}

/** A user's messages and labels. */
async function listMailbox(client: GmailClient, user: string, signal: AbortSignal) {
  const ids = await client.messageIds(user);
  const labels: (Label & { messageIds: string[] })[] = [];
  for (const label of await client.labels(user)) {
    signal.throwIfAborted();
    if (SKIPPED_LABELS.test(label.id)) continue;
    labels.push({ ...label, messageIds: await client.messageIds(user, label.id) });
  }
  return { ids, labels: labelsFile(labels) };
}

/** Downloads one message to `root`/path (a temporary name first); a failure for this message, or null. */
async function download(
  client: GmailClient,
  item: OutlineItem,
  root: string,
  signal: AbortSignal,
): Promise<FetchFailure | null> {
  const match = MESSAGE_PATH.exec(item.path);
  if (!match) return { path: item.path, message: "not a message of the listing" };
  const user = match[1]!;
  const id = match[2]!;
  const failed = (error: unknown, fallback: string) => {
    signal.throwIfAborted();
    if (error instanceof GmailError && error.scope === "source") throw error;
    return { path: item.path, message: messageOf(error, fallback) };
  };
  // The answer holds its place among the downloads in flight until the message is saved or discarded.
  let release = () => {};
  try {
    let body: { raw?: unknown; internalDate?: unknown } | null;
    try {
      const answer = await client.download(user, id, signal);
      release = answer.release;
      const { response } = answer;
      if (response.status === 404) {
        await response.body?.cancel();
        return { path: item.path, message: "no longer in the mailbox" };
      }
      if (!response.ok) return failed(await apiError(response, "download the message"), "not downloaded");
      body = (await response.json()) as typeof body;
    } catch (error) {
      return failed(error, "the download broke off");
    }
    // base64url only (Buffer.from would skip other characters; a length of 4n+1 holds no whole
    // bytes, and Buffer.from would drop the last character), and never an empty message.
    const encoded = typeof body?.raw === "string" ? body.raw : "";
    const raw =
      BASE64URL.test(encoded) && encoded.replace(/=+$/, "").length % 4 !== 1
        ? Buffer.from(encoded, "base64url")
        : null;
    if (!raw || raw.length === 0) return { path: item.path, message: "Gmail sent an unexpected answer" };
    const target = path.join(root, item.path);
    const temporary = `${target}.${randomBytes(4).toString("hex")}.download`;
    try {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(temporary, raw);
      const received = Number(body?.internalDate);
      if (Number.isSafeInteger(received) && received > 0) {
        await utimes(temporary, new Date(received), new Date(received));
      }
      await rename(temporary, target);
    } catch {
      // The file system's error names the path, with the user's address: it stays here.
      await rm(temporary, { force: true }).catch(() => undefined);
      signal.throwIfAborted();
      return { path: item.path, message: "the message could not be saved" };
    }
    return null;
  } finally {
    release();
  }
}

function clientOf(source: SourceRow, options: GmailClientOptions) {
  const key = parseServiceAccountKey(sourceSecret(source, "serviceAccountKey"));
  if (!key) throw new GmailError(NOT_A_KEY, null, "source");
  return new GmailClient(key, options);
}

/** Can the service account read every mailbox, and how many messages are there? */
export async function testGmail(
  source: SourceRow,
  options: Omit<GmailClientOptions, "signal"> = {},
): Promise<SourceTest> {
  const failed = (message: string): SourceTest => ({
    ok: false,
    message,
    items: null,
    bytes: null,
    freeBytes: null,
  });
  const { users } = source.config as GmailConfig;
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let total = 0;
  const problems = new Map<string, string>();
  try {
    const client = clientOf(source, { ...options, signal });
    await eachLimit(users, USER_CONCURRENCY, signal, async (user) => {
      try {
        const count = await client.messagesTotal(user);
        total += count;
      } catch (error) {
        if (signal.aborted || (error instanceof GmailError && error.scope === "source")) throw error;
        problems.set(user, messageOf(error, "the mailbox could not be read"));
      }
    });
  } catch (error) {
    return failed(
      signal.aborted
        ? "Gmail did not answer within 2 minutes"
        : messageOf(error, "Gmail could not be reached"),
    );
  }
  if (problems.size > 0) {
    if (problems.size === users.length && [...problems.values()].every((item) => item === USER_REFUSED)) {
      return failed(DELEGATION_MISSING);
    }
    const [user, problem] = users
      .filter((item) => problems.has(item))
      .map((item) => [item, problems.get(item)!])[0]!;
    const more =
      problems.size > 1 ? ` (and ${plural(problems.size - 1, "other mailbox", "other mailboxes")})` : "";
    return failed(`${user}: ${problem}${more}`);
  }
  return {
    ok: true,
    message: `Gmail answers for ${plural(users.length, "mailbox", "mailboxes")}. Spam and trash are not backed up.`,
    items: total,
    bytes: null,
    freeBytes: await freeBytes(stagingDir(source.id)),
  };
}

/**
 * The source for the backup: lists every mailbox (its messages and labels)
 * and downloads the messages it is given. A mailbox whose listing failed
 * keeps its folder as it is; throws when no mailbox could be listed.
 */
export function gmailOutline(
  source: SourceRow,
  options: { signal: AbortSignal; log: (line: string) => Promise<void> } & Omit<GmailClientOptions, "signal">,
): OutlineSource {
  const { users } = source.config as GmailConfig;
  const { signal, log, ...clientOptions } = options;
  const client = clientOf(source, { ...clientOptions, signal });
  return {
    // Most messages are far smaller, but a part must have room for the large ones (up to 25 MB and more).
    unknownSize: 1_000_000,
    keepOrder: true,
    async list() {
      const errors: string[] = [];
      const listed = new Map<string, Awaited<ReturnType<typeof listMailbox>>>();
      /** Mailboxes whose listing failed, with why. */
      const failed = new Map<string, string>();
      await eachLimit(users, USER_CONCURRENCY, signal, async (user) => {
        try {
          listed.set(user, await listMailbox(client, user, signal));
        } catch (error) {
          // A refusal of the key or the delegation concerns every mailbox: the run fails.
          signal.throwIfAborted();
          if (error instanceof GmailError && error.scope === "source") throw error;
          failed.set(user, messageOf(error, "the mailbox could not be listed"));
        }
      });
      const mailboxes = users.flatMap((user) => {
        const mailbox = listed.get(user);
        return mailbox ? [{ user, ...mailbox }] : [];
      });
      // Each mailbox's labels first, then the messages taking turns between the mailboxes: every
      // part of a first backup downloads from all of them at once, each at its own pace.
      const items: OutlineItem[] = mailboxes.map(({ user, labels }) => ({
        path: `${user}/labels.json`,
        version: createHash("sha256").update(labels).digest("hex"),
        size: Buffer.byteLength(labels),
        modTime: null,
        content: labels,
      }));
      let longest = 0;
      let messages = 0;
      for (const { ids } of mailboxes) {
        longest = Math.max(longest, ids.length);
        messages += ids.length;
      }
      for (let index = 0; index < longest; index += 1) {
        for (const { user, ids } of mailboxes) {
          const id = ids[index];
          if (id !== undefined) {
            items.push({ path: `${user}/messages/${id}.eml`, version: id, size: null, modTime: null });
          }
        }
      }
      const reasons = users.filter((user) => failed.has(user)).map((user) => failed.get(user)!);
      if (users.length > 0 && reasons.length === users.length) {
        // Refused for every user: the delegation is missing.
        if (reasons.every((reason) => reason === USER_REFUSED)) {
          throw new GmailError(DELEGATION_MISSING, null, "source");
        }
        throw new GmailError(`No mailbox could be listed: ${reasons[0]}`);
      }
      for (const user of users) if (failed.has(user)) errors.push(`${user}: ${failed.get(user)}`);
      await log(`${plural(users.length - failed.size, "mailbox", "mailboxes")}, ${messages} messages`);
      return {
        items,
        errors,
        warnings:
          failed.size > 0
            ? [
                `${plural(failed.size, "mailbox", "mailboxes")} could not be listed; the snapshot keeps their earlier backup`,
              ]
            : [],
        // A mailbox whose listing failed stays as it is; mailboxes no longer listed leave the copy.
        keep: (file) => failed.has(file.split("/")[0] ?? ""),
      };
    },
    async fetch(batch, root) {
      const failures: FetchFailure[] = [];
      // The mailboxes at once, each at its own pace (the client keeps it and limits the downloads in
      // flight). A failure of the whole source stops the part's other downloads, also those waiting.
      await eachLimit(
        batch,
        MAILBOX_DOWNLOADS,
        signal,
        async (item, stopped) => {
          const failure = await download(client, item, root, stopped);
          if (failure) failures.push(failure);
        },
        (item) => item.path.split("/", 1)[0]!,
      );
      return failures;
    },
  };
}
