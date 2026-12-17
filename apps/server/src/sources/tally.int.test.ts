import path from "node:path";
import { text } from "node:stream/consumers";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runSchema } from "@backup/shared/api/runs";
import { DEFAULT_RETENTION } from "@backup/shared/api/schedule";
import { getDb } from "../db/client";
import { runs } from "../db/schema";
import { dumpSnapshot, listSnapshots, sourceTag } from "../restic/restic";
import { openRepository } from "../target/target";
import { createUser, request, resetDatabase, setUpTarget } from "../test/helpers";
import { executeNext } from "../worker/execute";
import { stagingDir } from "./outline";
import { getSourceRow } from "./service";

vi.mock("../auth/resolve", () => import("../test/resolve-mock"));

beforeEach(resetDatabase);
afterEach(() => vi.unstubAllGlobals());

it("backs up completed Tally responses and reuses uploads, without keeping links or partial answers", async () => {
  const admin = await createUser({ isSuperadmin: true });
  const userId = admin.id;
  await setUpTarget(admin);
  const apiKey = "tly-example-1234";
  const body = {
    kind: "tally",
    name: "Surveys",
    schedule: { type: "daily", time: "02:00" },
    retention: DEFAULT_RETENTION,
  };
  const missing = await request("POST", "/api/v1/sources", { userId, body });
  expect(missing.status).toBe(422);
  expect(missing.body.error.fields["secrets.apiKey"]).toBeTruthy();
  const created = await request("POST", "/api/v1/sources", {
    userId,
    body: { ...body, secrets: { apiKey } },
  });
  expect(created.status).toBe(201);
  expect(JSON.stringify(created.body)).not.toContain(apiKey);
  const id = created.body.source.id as string;
  const route = `/api/v1/sources/${id}`;
  expect((await getSourceRow(getDb(), id)).secrets.apiKey).not.toContain(apiKey);
  const changed = await request("PUT", route, { userId, body });
  expect(changed.body.config).toEqual({ apiKeyHint: "…1234" });

  let downloads = 0;
  let signature = "signed-link";
  const detail = {
    id: "survey",
    status: "PUBLISHED",
    blocks: [{ type: "FILE_UPLOAD" }],
    settings: { language: "en" },
  };
  const questions = [{ id: "q", type: "FILE_UPLOAD", title: "Your attachment" }];
  const mock: typeof fetch = async (input, init) => {
    const { pathname, searchParams, origin } = new URL(String(input));
    if (origin === "https://storage.tally.so") {
      downloads++;
      if (init?.headers || pathname !== "/private/file") return new Response(null, { status: 403 });
      return new Response("restored bytes");
    }
    if (
      origin !== "https://api.tally.so" ||
      new Headers(init?.headers).get("authorization") !== `Bearer ${apiKey}`
    ) {
      return new Response("refused", { status: 401 });
    }
    if (pathname === "/forms") return Response.json({ items: [detail], total: 1, hasMore: false, page: 1 });
    if (pathname === "/forms/survey") return Response.json(detail);
    if (pathname !== "/forms/survey/submissions" || searchParams.get("filter") !== "completed") {
      return new Response(null, { status: 400 });
    }
    return Response.json({
      page: 1,
      hasMore: false,
      totalNumberOfSubmissionsPerFilter: { completed: 1, partial: 1 },
      questions,
      submissions: [true, false].map((isCompleted) => {
        const name = isCompleted ? "file" : "unfinished";
        const url = `https://storage.tally.so/private/${name}?signature=${signature}`;
        return {
          id: name,
          formId: "survey",
          isCompleted,
          previewUrl: url,
          pdfUrl: url,
          responses: [
            {
              id: "r",
              questionId: "q",
              formattedAnswer: url,
              answer: [{ id: "upload", name: "../original.txt", url, size: 14 }],
            },
          ],
        };
      }),
    });
  };
  vi.stubGlobal("fetch", mock);
  const test = await request("POST", route + "/test", { userId, body: {} });
  expect(test.body).toMatchObject({ ok: true, items: 1 });

  async function backup() {
    const queued = await request("POST", route + "/run", { userId, body: {} });
    expect(runSchema.parse(queued.body).sourceKind).toBe("tally");
    expect(await executeNext(getDb())).toBe(true);
    const [run] = await getDb()
      .select()
      .from(runs)
      .where(eq(runs.id, queued.body.id as string));
    return run!;
  }
  const first = await backup();
  expect(first).toMatchObject({ status: "succeeded", error: null });
  expect(downloads).toBe(1);
  expect(JSON.stringify(first.log)).not.toMatch(/signed-link|original.txt|unfinished|tly-example/);
  signature = "rotated-link";
  expect((await backup()).status).toBe("succeeded");
  expect(downloads).toBe(1);
  const repository = await openRepository(getDb());
  const snapshots = await listSnapshots(repository, sourceTag(id));
  expect(snapshots).toHaveLength(2);
  expect(snapshots[0]!.files).toBe(4);
  async function restore(file: string) {
    const dump = dumpSnapshot(repository, {
      snapshotId: snapshots[0]!.id,
      path: path.join(stagingDir(id), file),
    });
    const [content] = await Promise.all([text(dump.stream), dump.done]);
    return content;
  }
  expect(JSON.parse(await restore("forms/survey/form.json"))).toEqual(detail);
  expect(JSON.parse(await restore("forms/survey/questions.json"))).toEqual(questions);
  const saved = await restore("forms/survey/submissions-1.ndjson");
  expect(saved).not.toMatch(/unfinished|signed-link|rotated-link|storage.tally.so/);
  const uploadPath = "forms/survey/uploads/file/upload";
  expect(JSON.parse(saved)).toMatchObject({
    id: "file",
    responses: [{ answer: [{ name: "../original.txt", path: uploadPath }] }],
  });
  expect(await restore(uploadPath)).toBe("restored bytes");

  await request("PUT", route, { userId, body: { ...body, secrets: { apiKey: "tly-replaced" } } });
  expect(await backup()).toMatchObject({ status: "failed", error: "Tally refused the API key" });
  expect(await listSnapshots(repository, sourceTag(id))).toHaveLength(2);
}, 60_000);
