import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encryptSecret } from "../core/crypto";
import { employeesCsv, personFolder, personioOutline, plainValue } from "./personio";
import type { SourceRow } from "./service";

/** A stand-in for Personio's API: v2 token, v1 attributes and employees, v2 documents. */
function fakePersonio(options: {
  documents: Record<string, { id: number; name: string; body: string }[]>;
  refuseDocs?: boolean;
}) {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(`${init?.method ?? "GET"} ${url.pathname}${url.search}`);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (url.pathname === "/v2/auth/token") {
      const form = new URLSearchParams(String(init?.body));
      return form.get("client_secret") === "secret"
        ? json({ access_token: "papi-token" })
        : json({ error: "invalid_client" }, 401);
    }
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer papi-token");
    expect(new Headers(init?.headers).get("x-personio-app-id")).toBe("MELDGROVE_BACKUP");
    if (url.pathname === "/v1/company/employees/attributes") {
      return json({
        data: [
          { key: "first_name", label: "First name" },
          { key: "last_name", label: "Last name" },
          { key: "department", label: "Department" },
        ],
      });
    }
    if (url.pathname === "/v1/company/employees") {
      const offset = Number(url.searchParams.get("offset"));
      const people = [
        {
          id: { value: 7 },
          first_name: { value: "Ada" },
          last_name: { value: "Lovelace" },
          department: { value: { type: "Department", attributes: { name: "Research" } } },
        },
        {
          id: { value: 9 },
          first_name: { value: "Grace" },
          last_name: { value: "Hopper" },
          department: { value: null },
        },
      ];
      return json({
        data: offset === 0 ? people.map((attributes) => ({ type: "Employee", attributes })) : [],
        metadata: { total_elements: 2 },
      });
    }
    if (url.pathname === "/v1/company/document-categories")
      return json({ data: [{ id: 1, attributes: { name: "Contracts" } }] });
    if (url.pathname === "/v2/document-management/documents") {
      if (options.refuseDocs) return json({}, 403);
      const owner = url.searchParams.get("owner_id")!;
      const list = options.documents[owner] ?? [];
      // Page by page: the next link leaves out owner_id, as Personio's examples do.
      const cursor = Number(url.searchParams.get("cursor") ?? 0);
      return json({
        _data: list
          .slice(cursor, cursor + 1)
          .map((item) => ({ id: item.id, name: item.name, size: item.body.length })),
        _meta: {
          links:
            cursor + 1 < list.length
              ? { next: { href: `/v2/document-management/documents?cursor=${cursor + 1}` } }
              : {},
        },
      });
    }
    const download = /^\/v2\/document-management\/documents\/(\d+)\/download$/.exec(url.pathname);
    if (download) {
      expect(new Headers(init?.headers).get("accept")).toBe("*/*");
      const item = Object.values(options.documents)
        .flat()
        .find((entry) => String(entry.id) === download[1]);
      return item ? new Response(item.body) : json({}, 404);
    }
    return json({}, 404);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

let root: string;
const source = (documents = true) =>
  ({
    id: "11111111-1111-4111-8111-111111111111",
    config: { baseUrl: "https://api.personio.test", clientId: "client", documents },
    secrets: { clientSecret: encryptSecret("secret") },
  }) as unknown as SourceRow;

const outlineOf = (fetchImpl: typeof fetch, documents = true) =>
  personioOutline(source(documents), {
    signal: new AbortController().signal,
    log: async () => undefined,
    fetchImpl,
  });

describe("the Personio export", () => {
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "backup-personio-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("lists people, attributes and documents, and downloads the documents it is given", async () => {
    const documents = {
      "7": [
        { id: 101, name: "Contract.pdf", body: "contract" },
        { id: 102, name: "Payslip 2026/10.pdf", body: "payslip" },
      ],
    };
    const fake = fakePersonio({ documents });
    const outline = outlineOf(fake.fetchImpl);
    const listing = await outline.list(new Map());
    expect(listing.warnings).toEqual([]);
    expect(listing.items.map((item) => item.path).sort()).toEqual(
      [
        "attributes.json",
        "document-categories.json",
        "documents/7 Lovelace, Ada/101 Contract.pdf",
        "documents/7 Lovelace, Ada/102 Payslip 2026 10.pdf",
        "documents/7 Lovelace, Ada/documents.json",
        "documents/9 Hopper, Grace/documents.json",
        "employees.csv",
        "employees.json",
        "export.json",
      ].sort(),
    );
    const csv = listing.items.find((item) => item.path === "employees.csv")!;
    expect(csv.content).toBe(
      "﻿ID,First name,Last name,Department\r\n7,Ada,Lovelace,Research\r\n9,Grace,Hopper,\r\n",
    );
    // A list's version is its content's hash: an unchanged list is not saved again.
    expect(
      (await outlineOf(fake.fetchImpl).list(new Map())).items.find((item) => item.path === "employees.csv")!
        .version,
    ).toBe(csv.version);
    const contract = listing.items.find((item) => item.path.endsWith("101 Contract.pdf"))!;
    expect(contract).toMatchObject({ version: "8", size: 8, modTime: null });
    expect(contract.content).toBeUndefined();

    fake.calls.length = 0;
    expect(await outline.fetch([contract], root)).toEqual([]);
    expect(fake.calls).toEqual(["GET /v2/document-management/documents/101/download"]);
    expect(await readFile(path.join(root, contract.path), "utf8")).toBe("contract");
    expect(await readdir(path.join(root, "documents", "7 Lovelace, Ada"))).toEqual(["101 Contract.pdf"]);
  });

  it("goes on without documents when Personio refuses them, with a warning, and keeps their files", async () => {
    const fake = fakePersonio({ documents: {}, refuseDocs: true });
    const listing = await outlineOf(fake.fetchImpl).list(new Map());
    expect(listing.items.some((item) => item.path === "employees.json")).toBe(true);
    expect(listing.warnings!.join(" ")).toMatch(/could not be read/);
    expect(listing.keep!("documents/7 Lovelace, Ada/101 Contract.pdf")).toBe(true);
    expect(listing.keep!("employees.json")).toBe(false);
  });

  it("never drops a person's documents when Personio answers without the list", async () => {
    const documents = { "7": [{ id: 101, name: "Contract.pdf", body: "contract" }] };
    const fake = fakePersonio({ documents });
    const broken = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).includes("/v2/document-management/documents?owner_id=7")
        ? new Response(JSON.stringify({ unexpected: true }), {
            headers: { "content-type": "application/json" },
          })
        : fake.fetchImpl(input, init)) as typeof fetch;
    const listing = await outlineOf(broken).list(new Map());
    expect(listing.warnings!.join(" ")).toMatch(/could not be read/);
    expect(listing.keep!("documents/7 Lovelace, Ada/101 Contract.pdf")).toBe(true);
    // Grace's list came: documents gone from it leave the copy.
    expect(listing.keep!("documents/9 Hopper, Grace/55 Old.pdf")).toBe(false);
  });

  it("leaves documents out when they are switched off", async () => {
    const fake = fakePersonio({ documents: { "7": [{ id: 101, name: "Contract.pdf", body: "contract" }] } });
    const listing = await outlineOf(fake.fetchImpl, false).list(new Map());
    expect(listing.items.some((item) => item.path.startsWith("documents/"))).toBe(false);
    expect(listing.keep!("documents/7 Lovelace, Ada/101 Contract.pdf")).toBe(false);
  });

  it("reports a document Personio does not hand out, and fails when the credential is wrong", async () => {
    const fake = fakePersonio({ documents: { "7": [{ id: 101, name: "Contract.pdf", body: "contract" }] } });
    const outline = outlineOf(fake.fetchImpl);
    const listing = await outline.list(new Map());
    const contract = listing.items.find((item) => item.path.endsWith("101 Contract.pdf"))!;
    const missing = { ...contract, path: "documents/7 Lovelace, Ada/999 Gone.pdf" };
    expect(await outline.fetch([missing], root)).toEqual([
      { path: missing.path, message: "not in the list of documents" },
    ]);

    const wrong = source();
    wrong.secrets = { clientSecret: encryptSecret("wrong") };
    await expect(
      personioOutline(wrong, {
        signal: new AbortController().signal,
        log: async () => undefined,
        fetchImpl: fake.fetchImpl,
      }).list(new Map()),
    ).rejects.toThrow(/refused the client ID or secret/);
  });

  // A deploy gives the worker a minute to stop: after that its run counts as lost, and a manual one fails.
  it("stops at once while it waits for Personio's rate limit", async () => {
    const stop = new AbortController();
    const listing = personioOutline(source(), {
      signal: stop.signal,
      log: async () => undefined,
      fetchImpl: async () => {
        setTimeout(() => stop.abort(), 20);
        return new Response(null, { status: 429, headers: { "retry-after": "120" } });
      },
    }).list(new Map());
    await expect(listing).rejects.toMatchObject({ name: "AbortError" });
  });

  it("reads Personio's value shapes", () => {
    expect(plainValue({ value: "Ada" })).toBe("Ada");
    expect(plainValue({ value: { type: "Department", attributes: { name: "Research" } } })).toBe("Research");
    expect(plainValue({ value: [{ attributes: { name: "A" } }, { attributes: { name: "B" } }] })).toBe(
      "A; B",
    );
    expect(plainValue({ value: null })).toBe("");
    expect(
      employeesCsv(
        [{ key: "note", label: "Note" }],
        [{ id: "1", attributes: { note: { value: 'Says "hi", twice' } } }],
      ),
    ).toContain('"Says ""hi"", twice"');
    expect(
      personFolder({ id: "3", attributes: { first_name: { value: "A/B" }, last_name: { value: "C" } } }),
    ).toBe("3 C, A B");
  });
});
