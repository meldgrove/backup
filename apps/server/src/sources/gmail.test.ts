import { createHash, generateKeyPairSync, verify } from "node:crypto";
import type * as Fs from "node:fs/promises";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encryptSecret } from "../core/crypto";
import { GMAIL_SCOPE } from "@backup/shared/api/sources";
import { GmailClient, gmailOutline, serviceAccountAssertion, testGmail } from "./gmail";
import { planParts, type OutlineItem } from "./outline";
import type { ServiceAccountKey, SourceRow } from "./service";

/** Wraps the saving of files (tests make it slow); null: as it is. */
const disk = vi.hoisted(() => ({
  write: null as ((file: string, write: () => Promise<void>) => Promise<void>) | null,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof Fs>();
  return {
    ...fs,
    writeFile: (...args: Parameters<typeof fs.writeFile>) =>
      disk.write ? disk.write(String(args[0]), () => fs.writeFile(...args)) : fs.writeFile(...args),
  };
});

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const key: ServiceAccountKey = {
  type: "service_account",
  client_email: "backup@project.iam.gserviceaccount.com",
  client_id: "112233445566778899",
  private_key: privateKey,
  private_key_id: "k1",
};

const ADA = "ada@example.org";
const GRACE = "grace@example.org";
const RECEIVED = Date.UTC(2026, 10, 2, 9, 30);

type Mailbox = {
  messages: Record<string, Buffer>;
  labels: { id: string; name: string; type: string; messageIds: string[] }[];
  total?: number;
};

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const claimsOf = (assertion: string) =>
  JSON.parse(Buffer.from(assertion.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;

/** A stand-in for Google's token endpoint and the Gmail API; message lists come 2 per page. */
function fakeGmail(options: {
  mailboxes: Record<string, Mailbox>;
  /** Sign-ins Google refuses, by user. */
  refuse?: Record<string, { error: string; error_description: string }>;
  /** Messages Gmail answers with 429 once. */
  throttle?: string[];
  /** Changes each page of a user's message lists. */
  listPage?: Record<string, (page: Record<string, unknown>) => Record<string, unknown>>;
  /** Gmail's answer to downloading a message, by ID, instead of the message. */
  answers?: Record<string, unknown>;
}) {
  const calls: string[] = [];
  const throttled = new Set<string>();
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.href === "https://oauth2.googleapis.com/token") {
      expect(init?.method).toBe("POST");
      const form = new URLSearchParams(String(init?.body));
      expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
      const claims = claimsOf(form.get("assertion")!);
      expect(claims).toMatchObject({ iss: key.client_email, scope: GMAIL_SCOPE });
      const user = String(claims.sub);
      calls.push(`token ${user}`);
      const refusal = options.refuse?.[user];
      if (refusal) return json(refusal, refusal.error === "unauthorized_client" ? 401 : 400);
      return json({ access_token: `token-${user}`, expires_in: 3599, token_type: "Bearer" });
    }
    const user = new Headers(init?.headers).get("authorization")?.replace(/^Bearer token-/, "") ?? "";
    const mailbox = options.mailboxes[user];
    if (!mailbox || !url.pathname.startsWith("/gmail/v1/users/me/")) return json({}, 401);
    const route = url.pathname.slice("/gmail/v1/users/me".length);
    calls.push(`${user} GET ${route}${url.search}`);
    if (route === "/profile") {
      return json({ emailAddress: user, messagesTotal: mailbox.total ?? 0, historyId: "1" });
    }
    if (route === "/labels") {
      return json({ labels: mailbox.labels.map(({ id, name, type }) => ({ id, name, type })) });
    }
    if (route === "/messages") {
      expect(url.searchParams.get("maxResults")).toBe("500");
      expect(url.searchParams.get("includeSpamTrash")).toBe("false");
      const label = url.searchParams.get("labelIds");
      const ids = label
        ? (mailbox.labels.find((item) => item.id === label)?.messageIds ?? [])
        : Object.keys(mailbox.messages);
      const start = Number(url.searchParams.get("pageToken") ?? 0);
      const page = ids.slice(start, start + 2);
      const body = {
        // Gmail leaves out `messages` when there are none.
        ...(page.length > 0 ? { messages: page.map((id) => ({ id, threadId: id })) } : {}),
        ...(start + 2 < ids.length ? { nextPageToken: String(start + 2) } : {}),
        resultSizeEstimate: ids.length,
      };
      return json(options.listPage?.[user]?.(body) ?? body);
    }
    const message = /^\/messages\/([^/]+)$/.exec(route);
    if (message) {
      const id = message[1]!;
      expect(url.searchParams.get("format")).toBe("raw");
      if (options.throttle?.includes(id) && !throttled.has(id)) {
        throttled.add(id);
        return json({ error: { code: 429 } }, 429, { "retry-after": "3" });
      }
      if (options.answers?.[id] !== undefined) return json(options.answers[id]);
      const raw = mailbox.messages[id];
      if (!raw) return json({ error: { code: 404, message: "Requested entity was not found." } }, 404);
      return json({ id, raw: raw.toString("base64url"), internalDate: String(RECEIVED), sizeEstimate: 10 });
    }
    return json({}, 404);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const source = (users: string[]) =>
  ({
    id: "22222222-2222-4222-8222-222222222222",
    config: { users },
    secrets: { serviceAccountKey: encryptSecret(JSON.stringify(key)) },
  }) as unknown as SourceRow;

const waits: number[] = [];
const wait = async (ms: number) => {
  waits.push(ms);
};

/**
 * Time that passes only in waits: the wait that ends first ends once the
 * running work is idle, the clock then at its end.
 */
function virtualClock() {
  let now = 0;
  let scheduled = false;
  const timers: { at: number; resolve: () => void }[] = [];
  const fire = () => {
    scheduled = false;
    timers.sort((a, b) => a.at - b.at);
    const timer = timers.shift();
    if (!timer) return;
    now = Math.max(now, timer.at);
    timer.resolve();
    if (timers.length > 0) schedule();
  };
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    setImmediate(fire);
  };
  return {
    now: () => now,
    wait: (ms: number) =>
      new Promise<void>((resolve) => {
        waits.push(ms);
        timers.push({ at: now + ms, resolve });
        schedule();
      }),
  };
}

const outlineOf = (users: string[], fetchImpl: typeof fetch, clock?: ReturnType<typeof virtualClock>) =>
  gmailOutline(source(users), {
    signal: new AbortController().signal,
    log: async () => undefined,
    fetchImpl,
    ...(clock ?? { wait }),
  });

const messageItem = (user: string, id: string): OutlineItem => ({
  path: `${user}/messages/${id}.eml`,
  version: id,
  size: null,
  modTime: null,
});

const mailboxes = (): Record<string, Mailbox> => ({
  [ADA]: {
    messages: {
      m1: Buffer.from("From: grace@example.org\r\nSubject: Hello\r\n\r\nHi Ada\r\n"),
      m2: Buffer.from([0xfb, 0xff, 0xfe, 0x0d, 0x0a]),
      m3: Buffer.from("Subject: Minutes\r\n\r\n…\r\n"),
      m4: Buffer.from("Subject: Draft\r\n\r\n"),
      m5: Buffer.from("Subject: Invoice\r\n\r\n"),
    },
    labels: [
      { id: "UNREAD", name: "UNREAD", type: "system", messageIds: ["m5"] },
      { id: "INBOX", name: "INBOX", type: "system", messageIds: ["m2", "m1", "m5"] },
      { id: "SPAM", name: "SPAM", type: "system", messageIds: ["s1"] },
      { id: "TRASH", name: "TRASH", type: "system", messageIds: ["t1"] },
      { id: "CATEGORY_SOCIAL", name: "CATEGORY_SOCIAL", type: "system", messageIds: ["m1"] },
      { id: "Label_7", name: "Projects/Board", type: "user", messageIds: ["m3", "m1"] },
    ],
    total: 7,
  },
  [GRACE]: { messages: {}, labels: [{ id: "INBOX", name: "INBOX", type: "system", messageIds: [] }] },
});

describe("Gmail", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "backup-gmail-"));
    waits.length = 0;
  });
  afterEach(async () => {
    disk.write = null;
    await rm(root, { recursive: true, force: true });
  });

  it("signs the JWT bearer grant as the user, RS256 with the service account key", () => {
    const now = Date.UTC(2026, 11, 4, 10, 0, 0, 500);
    const assertion = serviceAccountAssertion(key, ADA, GMAIL_SCOPE, now);
    const [header, claims, signature] = assertion.split(".") as [string, string, string];
    expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({
      alg: "RS256",
      typ: "JWT",
      kid: "k1",
    });
    const iat = Math.floor(now / 1000);
    expect(claimsOf(assertion)).toEqual({
      iss: "backup@project.iam.gserviceaccount.com",
      sub: ADA,
      scope: "https://www.googleapis.com/auth/gmail.readonly",
      aud: "https://oauth2.googleapis.com/token",
      iat,
      exp: iat + 3600,
    });
    const signed = Buffer.from(`${header}.${claims}`);
    expect(verify("sha256", signed, publicKey, Buffer.from(signature, "base64url"))).toBe(true);
    expect(
      verify("sha256", Buffer.from(`${header}.${claims}x`), publicKey, Buffer.from(signature, "base64url")),
    ).toBe(false);
  });

  it("keeps each user's token until shortly before it expires", async () => {
    const fake = fakeGmail({ mailboxes: mailboxes() });
    let now = Date.UTC(2026, 11, 4, 10);
    const client = new GmailClient(key, { fetchImpl: fake.fetchImpl, now: () => now });
    expect(await client.token(ADA)).toBe(`token-${ADA}`);
    expect(await client.token(ADA)).toBe(`token-${ADA}`);
    expect(await client.token(GRACE)).toBe(`token-${GRACE}`);
    now += 50 * 60_000;
    await client.token(ADA);
    expect(fake.calls.filter((call) => call.startsWith("token"))).toEqual([`token ${ADA}`, `token ${GRACE}`]);
    now += 6 * 60_000;
    await client.token(ADA);
    expect(fake.calls.filter((call) => call.startsWith("token"))).toEqual([
      `token ${ADA}`,
      `token ${GRACE}`,
      `token ${ADA}`,
    ]);
  });

  it("lists each mailbox's messages page by page, and its labels as one file", async () => {
    const fake = fakeGmail({ mailboxes: mailboxes() });
    const listing = await outlineOf([ADA, GRACE], fake.fetchImpl).list(new Map());
    expect(listing.warnings).toEqual([]);
    expect(listing.errors).toEqual([]);
    expect(listing.items.map((item) => item.path).sort()).toEqual([
      `${ADA}/labels.json`,
      `${ADA}/messages/m1.eml`,
      `${ADA}/messages/m2.eml`,
      `${ADA}/messages/m3.eml`,
      `${ADA}/messages/m4.eml`,
      `${ADA}/messages/m5.eml`,
      `${GRACE}/labels.json`,
    ]);
    // Three pages of two.
    expect(
      fake.calls.filter((call) => call.startsWith(`${ADA} GET /messages?`) && !call.includes("labelIds")),
    ).toHaveLength(3);
    expect(listing.items.find((item) => item.path === `${ADA}/messages/m3.eml`)).toEqual({
      path: `${ADA}/messages/m3.eml`,
      version: "m3",
      size: null,
      modTime: null,
    });

    // Labels without spam, trash and categories, sorted, so the file changes only with the labels.
    const labels = listing.items.find((item) => item.path === `${ADA}/labels.json`)!;
    expect(JSON.parse(String(labels.content))).toEqual({
      labels: [
        { id: "INBOX", name: "INBOX", type: "system", messageIds: ["m1", "m2", "m5"] },
        { id: "Label_7", name: "Projects/Board", type: "user", messageIds: ["m1", "m3"] },
        { id: "UNREAD", name: "UNREAD", type: "system", messageIds: ["m5"] },
      ],
    });
    expect(labels.version).toBe(createHash("sha256").update(String(labels.content)).digest("hex"));
    expect(labels.size).toBe(Buffer.byteLength(String(labels.content)));
    expect(fake.calls.some((call) => /labelIds=(SPAM|TRASH|CATEGORY_SOCIAL)/.test(call))).toBe(false);
    const again = await outlineOf([ADA, GRACE], fake.fetchImpl).list(new Map());
    expect(again.items.find((item) => item.path === `${ADA}/labels.json`)!.version).toBe(labels.version);

    // One sign-in per user and run.
    expect(fake.calls.filter((call) => call.startsWith("token")).sort()).toEqual([
      `token ${ADA}`,
      `token ${ADA}`,
      `token ${GRACE}`,
      `token ${GRACE}`,
    ]);
  });

  it("lists the messages taking turns between the mailboxes, each mailbox's labels first", async () => {
    const boxes = mailboxes();
    boxes[GRACE]!.messages = {
      g1: Buffer.from("Subject: One\r\n\r\n"),
      g2: Buffer.from("Subject: Two\r\n\r\n"),
    };
    const outline = outlineOf([ADA, GRACE], fakeGmail({ mailboxes: boxes }).fetchImpl);
    const listing = await outline.list(new Map());
    // In the order of the users, whichever mailbox's listing ends first.
    expect(listing.items.map((item) => item.path)).toEqual([
      `${ADA}/labels.json`,
      `${GRACE}/labels.json`,
      `${ADA}/messages/m1.eml`,
      `${GRACE}/messages/g1.eml`,
      `${ADA}/messages/m2.eml`,
      `${GRACE}/messages/g2.eml`,
      `${ADA}/messages/m3.eml`,
      `${ADA}/messages/m4.eml`,
      `${ADA}/messages/m5.eml`,
    ]);
    // The parts keep that order: each downloads from both mailboxes while both have messages.
    const messages = listing.items.filter((item) => item.content === undefined);
    expect(
      planParts(messages, 2e6, outline).map((part) => part.map((item) => item.path.split("/")[0])),
    ).toEqual([[ADA, GRACE], [ADA, GRACE], [ADA, ADA], [ADA]]);
  });

  it("keeps the folder of a mailbox it could not list, and fails when it could list none", async () => {
    const refused = { error: "invalid_grant", error_description: "Invalid email or User ID" };
    const fake = fakeGmail({ mailboxes: mailboxes(), refuse: { [GRACE]: refused } });
    const listing = await outlineOf([ADA, GRACE], fake.fetchImpl).list(new Map());
    expect(listing.errors).toEqual([`${GRACE}: Not a user of the Workspace`]);
    expect(listing.warnings).toEqual([
      "1 mailbox could not be listed; the snapshot keeps their earlier backup",
    ]);
    expect(listing.items.some((item) => item.path.startsWith(`${GRACE}/`))).toBe(false);
    expect(listing.keep!(`${GRACE}/messages/m9.eml`)).toBe(true);
    expect(listing.keep!(`${GRACE}/labels.json`)).toBe(true);
    expect(listing.keep!(`${ADA}/messages/m9.eml`)).toBe(false);
    // A mailbox no longer in the source leaves the copy; earlier snapshots keep it.
    expect(listing.keep!("old@example.org/labels.json")).toBe(false);

    const none = fakeGmail({ mailboxes: mailboxes(), refuse: { [ADA]: refused, [GRACE]: refused } });
    // The run's error reaches the server's logs: no addresses in it.
    await expect(outlineOf([ADA, GRACE], none.fetchImpl).list(new Map())).rejects.toThrow(
      /^No mailbox could be listed: Not a user of the Workspace$/,
    );
  });

  it("fails, saying what to set up, when Google refuses the service account for every user", async () => {
    const missing = {
      error: "unauthorized_client",
      error_description: "Client is unauthorized to retrieve access tokens using this method.",
    };
    const fake = fakeGmail({ mailboxes: mailboxes(), refuse: { [ADA]: missing, [GRACE]: missing } });
    const message =
      "Google refused the service account: allow its client ID the scope https://www.googleapis.com/auth/gmail.readonly under domain-wide delegation";
    await expect(outlineOf([ADA, GRACE], fake.fetchImpl).list(new Map())).rejects.toThrow(message);
    expect(await testGmail(source([ADA, GRACE]), { fetchImpl: fake.fetchImpl, wait })).toMatchObject({
      ok: false,
      message,
    });
  });

  it("fails only that mailbox when Google refuses the service account for one user", async () => {
    // Google answers so for a user of another domain, which the delegation does not cover.
    const refused = {
      error: "unauthorized_client",
      error_description: "Client is unauthorized to retrieve access tokens using this method.",
    };
    const fake = fakeGmail({ mailboxes: mailboxes(), refuse: { [GRACE]: refused } });
    const listing = await outlineOf([ADA, GRACE], fake.fetchImpl).list(new Map());
    expect(listing.errors).toEqual([
      `${GRACE}: Google refused the service account for this user: not in the Workspace, or no delegation`,
    ]);
    expect(listing.items.filter((item) => item.path.startsWith(`${ADA}/`))).toHaveLength(6);
    expect(listing.keep!(`${GRACE}/messages/m9.eml`)).toBe(true);
  });

  it("fails a mailbox's listing, never lists it short, on a page it cannot read in full", async () => {
    const pages: ((page: Record<string, unknown>) => Record<string, unknown>)[] = [
      // Without messages, while there are some.
      (page) => ({ ...page, messages: undefined }),
      // A message without an ID, or with one the copy cannot hold.
      (page) => ({ ...page, messages: [...(page.messages as object[]), { threadId: "t9" }] }),
      (page) => ({ ...page, messages: [...(page.messages as object[]), { id: "" }] }),
      (page) => ({ ...page, messages: [...(page.messages as object[]), { id: "../m9" }] }),
      // A next page that cannot be asked for.
      (page) => ({ ...page, nextPageToken: 2 }),
      (page) => ({ ...page, nextPageToken: "" }),
    ];
    for (const listPage of pages) {
      const fake = fakeGmail({ mailboxes: mailboxes(), listPage: { [ADA]: listPage } });
      const listing = await outlineOf([ADA, GRACE], fake.fetchImpl).list(new Map());
      expect(listing.errors).toEqual([`${ADA}: Gmail sent an unexpected answer to list messages`]);
      expect(listing.items.some((item) => item.path.startsWith(`${ADA}/`))).toBe(false);
      expect(listing.keep!(`${ADA}/messages/m1.eml`)).toBe(true);
    }
  });

  it("downloads messages as .eml files, waits when Gmail asks to, and reports messages gone", async () => {
    const fake = fakeGmail({ mailboxes: mailboxes(), throttle: ["m2"] });
    const outline = outlineOf([ADA, GRACE], fake.fetchImpl, virtualClock());
    const listing = await outline.list(new Map());
    const wanted = listing.items.filter((item) => /m[12]\.eml$/.test(item.path));
    const gone = { path: `${ADA}/messages/m404.eml`, version: "m404", size: null, modTime: null };
    fake.calls.length = 0;

    expect(await outline.fetch([...wanted, gone], root)).toEqual([
      { path: gone.path, message: "no longer in the mailbox" },
    ]);
    // base64url, not base64: these bytes encode with "-" and "_".
    expect(await readFile(path.join(root, ADA, "messages", "m2.eml"))).toEqual(mailboxes()[ADA]!.messages.m2);
    expect(await readFile(path.join(root, ADA, "messages", "m1.eml"), "utf8")).toContain("Subject: Hello");
    expect((await stat(path.join(root, ADA, "messages", "m1.eml"))).mtimeMs).toBe(RECEIVED);
    // Only the requested files, no temporary ones.
    expect((await readdir(path.join(root, ADA, "messages"))).sort()).toEqual(["m1.eml", "m2.eml"]);
    expect(waits).toContain(3000);
    expect(fake.calls.filter((call) => call.includes("/messages/m2"))).toHaveLength(2);
  });

  it("keeps each mailbox's downloads under Gmail's quota, and all wait out a rate limit", async () => {
    const clock = virtualClock();
    const fake = fakeGmail({ mailboxes: mailboxes() });
    // Gmail refuses the first download, and every download in the 3 seconds after it.
    let limitedUntil: number | null = null;
    const sent: { at: number; status: number }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const at = clock.now();
      if (!String(input).includes("format=raw")) return fake.fetchImpl(input, init);
      if (limitedUntil === null || at < limitedUntil) {
        limitedUntil ??= at + 3000;
        sent.push({ at, status: 429 });
        return json({ error: { code: 429 } }, 429, { "retry-after": "3" });
      }
      const response = await fake.fetchImpl(input, init);
      sent.push({ at, status: response.status });
      return response;
    }) as typeof fetch;
    const ids = Object.keys(mailboxes()[ADA]!.messages);
    const outline = outlineOf([ADA], fetchImpl, clock);

    expect(
      await outline.fetch(
        ids.map((id) => messageItem(ADA, id)),
        root,
      ),
    ).toEqual([]);
    expect((await readdir(path.join(root, ADA, "messages"))).sort()).toEqual(ids.map((id) => `${id}.eml`));
    // One refusal: the other downloads waited for it to pass instead of trying.
    expect(sent.filter((request) => request.status === 429)).toEqual([{ at: 0, status: 429 }]);
    expect(sent.filter((request) => request.status === 200).every((request) => request.at >= 3000)).toBe(
      true,
    );
    // Gmail's quota: 6,000 units a minute per user, 60 per download: one each 600 ms at most.
    const times = sent.map((request) => request.at).sort((a, b) => a - b);
    for (const [index, at] of times.entries())
      if (index > 0) expect(at - times[index - 1]!).toBeGreaterThanOrEqual(600);
  });

  it("downloads the mailboxes at once, each at its own pace, also while one waits out a rate limit", async () => {
    const clock = virtualClock();
    const boxes = mailboxes();
    boxes[GRACE]!.messages = Object.fromEntries(
      ["g1", "g2", "g3", "g4"].map((id) => [id, Buffer.from(`Subject: ${id}\r\n\r\n`)]),
    );
    // Ada's first download meets a rate limit of 3 seconds.
    const fake = fakeGmail({ mailboxes: boxes, throttle: ["m1"] });
    const sent: { user: string; at: number; status: number }[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await fake.fetchImpl(input, init);
      if (String(input).includes("format=raw")) {
        const user = new Headers(init?.headers).get("authorization")!.replace(/^Bearer token-/, "");
        sent.push({ user, at: clock.now(), status: response.status });
      }
      return response;
    }) as typeof fetch;
    // In the order of their paths: one mailbox after the other.
    const batch = [
      ...["m1", "m2", "m3", "m4"].map((id) => messageItem(ADA, id)),
      ...["g1", "g2", "g3", "g4"].map((id) => messageItem(GRACE, id)),
    ];

    expect(await outlineOf([ADA, GRACE], fetchImpl, clock).fetch(batch, root)).toEqual([]);
    expect(await readdir(path.join(root, GRACE, "messages"))).toHaveLength(4);
    expect(await readdir(path.join(root, ADA, "messages"))).toHaveLength(4);
    const of = (user: string) => sent.filter((request) => request.user === user);
    // Both start at once; Grace's mailbox goes on at its pace while Ada's waits out the limit.
    expect(of(ADA).map((request) => request.status)).toEqual([429, 200, 200, 200, 200]);
    expect(of(ADA)[0]!.at).toBe(0);
    expect(
      of(ADA)
        .slice(1)
        .every((request) => request.at >= 3000),
    ).toBe(true);
    expect(
      of(GRACE)
        .slice(0, 2)
        .map((request) => request.at),
    ).toEqual([0, 667]);
    for (const user of [ADA, GRACE]) {
      const times = of(user).map((request) => request.at);
      for (const [index, at] of times.entries())
        if (index > 0) expect(at - times[index - 1]!).toBeGreaterThanOrEqual(600);
    }
  });

  it("receives at most 8 answers at a time, at most 2 of a mailbox", async () => {
    const clock = virtualClock();
    const users = Array.from({ length: 6 }, (_, index) => `user${index}@example.org`);
    const boxes = Object.fromEntries(
      users.map((user): [string, Mailbox] => [
        user,
        {
          messages: Object.fromEntries(
            ["m1", "m2", "m3"].map((id) => [id, Buffer.from(`Subject: ${id}\r\n\r\n`)]),
          ),
          labels: [],
        },
      ]),
    );
    const fake = fakeGmail({ mailboxes: boxes });
    const running = new Map<string, number>();
    let most = 0;
    let mostOfOne = 0;
    const starts = new Map<string, number[]>();
    // Each answer takes a second.
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).includes("format=raw")) return fake.fetchImpl(input, init);
      const user = new Headers(init?.headers).get("authorization")!.replace(/^Bearer token-/, "");
      starts.set(user, [...(starts.get(user) ?? []), clock.now()]);
      running.set(user, (running.get(user) ?? 0) + 1);
      most = Math.max(
        most,
        [...running.values()].reduce((sum, count) => sum + count, 0),
      );
      mostOfOne = Math.max(mostOfOne, running.get(user)!);
      await clock.wait(1000);
      running.set(user, running.get(user)! - 1);
      return fake.fetchImpl(input, init);
    }) as typeof fetch;
    const batch = users.flatMap((user) => ["m1", "m2", "m3"].map((id) => messageItem(user, id)));

    expect(await outlineOf(users, fetchImpl, clock).fetch(batch, root)).toEqual([]);
    expect(most).toBe(8);
    expect(mostOfOne).toBe(2);
    for (const user of users) {
      const times = starts.get(user)!;
      expect(times).toHaveLength(3);
      for (const [index, at] of times.entries())
        if (index > 0) expect(at - times[index - 1]!).toBeGreaterThanOrEqual(600);
    }
  });

  it("holds at most 8 messages at a time, from the request until saved", async () => {
    const clock = virtualClock();
    const users = Array.from({ length: 8 }, (_, index) => `user${index}@example.org`);
    const boxes = Object.fromEntries(
      users.map((user): [string, Mailbox] => [
        user,
        {
          messages: Object.fromEntries(
            ["m1", "m2", "m3"].map((id) => [id, Buffer.from(`Subject: ${id}\r\n\r\n`)]),
          ),
          labels: [],
        },
      ]),
    );
    const fake = fakeGmail({ mailboxes: boxes });
    // Messages requested and not yet saved.
    let held = 0;
    let most = 0;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes("format=raw")) most = Math.max(most, (held += 1));
      return fake.fetchImpl(input, init);
    }) as typeof fetch;
    // A slow disk: each message takes a second to write; Gmail answers at once.
    disk.write = async (_file, write) => {
      await clock.wait(1000);
      await write();
      held -= 1;
    };
    const batch = users.flatMap((user) => ["m1", "m2", "m3"].map((id) => messageItem(user, id)));

    expect(await outlineOf(users, fetchImpl, clock).fetch(batch, root)).toEqual([]);
    for (const user of users) expect(await readdir(path.join(root, user, "messages"))).toHaveLength(3);
    expect(most).toBe(8);
  });

  it("sends no further download once an answer fails the whole source", async () => {
    const clock = virtualClock();
    const users = Array.from({ length: 16 }, (_, index) => `user${index}@example.org`);
    const boxes = Object.fromEntries(
      users.map((user): [string, Mailbox] => [
        user,
        {
          messages: Object.fromEntries(
            ["m1", "m2", "m3"].map((id) => [id, Buffer.from(`Subject: ${id}\r\n\r\n`)]),
          ),
          labels: [],
        },
      ]),
    );
    const fake = fakeGmail({ mailboxes: boxes });
    let answered = false;
    let sent = 0;
    let late = 0;
    // Each answer takes a second; the first is a refusal of the whole source.
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).includes("format=raw")) return fake.fetchImpl(input, init);
      if (answered) late += 1;
      const first = (sent += 1) === 1;
      await clock.wait(1000);
      if (first) {
        answered = true;
        return json(
          { error: { code: 403, status: "PERMISSION_DENIED", details: [{ reason: "SERVICE_DISABLED" }] } },
          403,
        );
      }
      return fake.fetchImpl(input, init);
    }) as typeof fetch;
    const batch = users.flatMap((user) => ["m1", "m2", "m3"].map((id) => messageItem(user, id)));

    await expect(outlineOf(users, fetchImpl, clock).fetch(batch, root)).rejects.toThrow(
      "Enable the Gmail API in the service account's Google Cloud project",
    );
    // Only those already in flight (8 places); none of those waiting for a place.
    expect(sent).toBe(8);
    expect(late).toBe(0);
  });

  it("stops waiting for a token once an answer fails the whole source", async () => {
    const clock = virtualClock();
    const users = [ADA, GRACE];
    const fake = fakeGmail({ mailboxes: mailboxes() });
    let tokens = 0;
    // Grace's token never comes: Google's token endpoint keeps failing. Ada's first download fails the source.
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const assertion = url.endsWith("/token")
        ? new URLSearchParams(String(init?.body)).get("assertion")
        : null;
      if (assertion && claimsOf(assertion).sub === GRACE) {
        tokens += 1;
        return json({ error: "internal_failure" }, 503);
      }
      if (!url.includes("format=raw")) return fake.fetchImpl(input, init);
      await clock.wait(1000);
      return json(
        { error: { code: 403, status: "PERMISSION_DENIED", details: [{ reason: "SERVICE_DISABLED" }] } },
        403,
      );
    }) as typeof fetch;
    const batch = users.map((user) => messageItem(user, "m1"));

    await expect(outlineOf(users, fetchImpl, clock).fetch(batch, root)).rejects.toThrow(
      "Enable the Gmail API in the service account's Google Cloud project",
    );
    // Not after the token's retries: the failure came at 1 s.
    expect(clock.now()).toBeLessThan(2000);
    expect(tokens).toBeGreaterThan(0);
  });

  it("keeps a mailbox waiting after a rate limit, also when it was the last try", async () => {
    const clock = virtualClock();
    const fake = fakeGmail({ mailboxes: mailboxes() });
    const sent: { route: string; at: number }[] = [];
    // Gmail answers every request for the profile with a rate limit of 3 seconds.
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/token")) return fake.fetchImpl(input, init);
      sent.push({ route: url.pathname.split("/").pop()!, at: clock.now() });
      if (url.pathname.endsWith("/profile")) {
        return json({ error: { code: 429 } }, 429, { "retry-after": "3" });
      }
      return fake.fetchImpl(input, init);
    }) as typeof fetch;
    const client = new GmailClient(key, { fetchImpl, ...clock });

    await expect(client.messagesTotal(ADA)).rejects.toThrow("Gmail answered HTTP 429 to read the mailbox");
    await client.labels(ADA);
    const profile = sent.filter((request) => request.route === "profile");
    expect(profile).toHaveLength(6);
    expect(sent.find((request) => request.route === "labels")!.at).toBe(profile.at(-1)!.at + 3000);
  });

  it("saves nothing of a download that is not a whole message in base64url", async () => {
    const answers = {
      m1: { id: "m1", raw: "" },
      // base64 with + and /, and text: Buffer.from would decode what it can.
      m2: { id: "m2", raw: "U3ViamVjdD8+Pz8/" },
      m3: { id: "m3", raw: "not a message!" },
      // One character holds no byte.
      m4: { id: "m4", raw: "A" },
      m5: { id: "m5" },
      // 4n+1 characters cannot be base64url: Buffer.from would drop the last one ("hel").
      m6: { id: "m6", raw: "aGVsb" },
      m7: { id: "m7", raw: "aGVsb==" },
    };
    const fake = fakeGmail({ mailboxes: mailboxes(), answers });
    const failures = await outlineOf([ADA], fake.fetchImpl).fetch(
      Object.keys(answers).map((id) => messageItem(ADA, id)),
      root,
    );
    expect(failures.sort((a, b) => String(a.path).localeCompare(String(b.path)))).toEqual(
      Object.keys(answers).map((id) => ({
        path: `${ADA}/messages/${id}.eml`,
        message: "Gmail sent an unexpected answer",
      })),
    );
    expect(await readdir(root)).toEqual([]);
  });

  it("names no address in what it throws: a file it cannot save fails that message", async () => {
    // The mailbox's folder cannot be made: a file has its name.
    await writeFile(path.join(root, ADA), "");
    const fake = fakeGmail({ mailboxes: mailboxes() });
    expect(await outlineOf([ADA], fake.fetchImpl).fetch([messageItem(ADA, "m1")], root)).toEqual([
      { path: `${ADA}/messages/m1.eml`, message: "the message could not be saved" },
    ]);
  });

  it("plans parts with room for large messages: 1 MB each while their size is unknown", () => {
    const outline = outlineOf([ADA], fakeGmail({ mailboxes: mailboxes() }).fetchImpl);
    const items = Array.from({ length: 2500 }, (_, index) => messageItem(ADA, `m${index}`));
    expect(planParts(items, 1e9, outline).map((part) => part.length)).toEqual([1000, 1000, 500]);
  });

  it("tests every mailbox and counts their messages", async () => {
    const fake = fakeGmail({ mailboxes: mailboxes() });
    const result = await testGmail(source([ADA, GRACE]), { fetchImpl: fake.fetchImpl, wait });
    expect(result).toMatchObject({
      ok: true,
      message: "Gmail answers for 2 mailboxes. Spam and trash are not backed up.",
      items: 7,
      bytes: null,
    });
    expect(typeof result.freeBytes).toBe("number");

    const refused = fakeGmail({
      mailboxes: mailboxes(),
      refuse: { [GRACE]: { error: "invalid_grant", error_description: "Invalid email or User ID" } },
    });
    expect(await testGmail(source([ADA, GRACE]), { fetchImpl: refused.fetchImpl, wait })).toMatchObject({
      ok: false,
      message: `${GRACE}: Not a user of the Workspace`,
      items: null,
    });
  });
});
