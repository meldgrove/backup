import { beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_RETENTION } from "@backup/shared/api/schedule";
import { getDb } from "../db/client";
import { runs, sources } from "../db/schema";
import { createUser, request, resetDatabase } from "../test/helpers";
import { checkAlerts } from "./notify";
import { checkDeadlines } from "./preparation";

vi.mock("../auth/resolve", () => import("../test/resolve-mock"));

beforeEach(resetDatabase);
const input = {
  kind: "app",
  name: "Login archive",
  schedule: { type: "daily", time: "03:35" },
  retention: DEFAULT_RETENTION,
  monitoring: { healthUrl: "https://login.example.org/health", preparationBy: "02:25", severity: "normal" },
};
const report = (token: string, body: unknown) =>
  request("POST", "/api/preparation/v1/report", { token, body });

async function setup() {
  const { id: userId } = await createUser({ isSuperadmin: true });
  const result = await request("POST", "/api/v1/sources", { userId, body: input });
  const path = "/api/v1/sources/" + result.body.source.id;
  const rotate = (admin = userId) =>
    request("POST", path + "/preparation-token", { userId: admin, body: {} });
  const view = async () => (await request("GET", path, { userId })).body;
  const {
    body: { token },
  } = await rotate();
  return { path, rotate, view, userId, token: token as string, agent: result.body.token as string };
}

it("limits reports to one source and rejects stale completions, paused sources and old tokens", async () => {
  const { userId, rotate, path, view, token, agent } = await setup();
  const admin = await createUser();
  expect((await rotate(admin.id)).status).toBe(403);
  expect((await report(agent, { status: "started" })).status).toBe(401);
  expect((await request("POST", "/api/agent/v1/poll", { token, body: {} })).status).toBe(401);
  expect(JSON.stringify(await getDb().select().from(sources))).not.toContain(token);
  const started = await report(token, { status: "started" });
  expect(started.status).toBe(200);
  expect((await report(token, { status: "started" })).status).toBe(409);
  expect((await report(token, { status: "failed", runId: started.body.runId })).status).toBe(200);
  await checkAlerts(getDb());
  expect(await view()).toMatchObject({
    status: "never",
    preparation: { status: "failed" },
    deliveries: { preparation: { problem: "failed" } },
  });
  const next = await report(token, { status: "started" });
  expect((await report(token, { status: "succeeded", runId: started.body.runId })).status).toBe(409);
  expect((await view()).preparation.problem).toBe("failed");
  const success = { status: "succeeded", runId: next.body.runId };
  expect((await report(token, success)).status).toBe(200);
  expect((await report(token, success)).status).toBe(200);
  const visible = await request("GET", path, { userId: admin.id });
  expect(JSON.stringify(visible.body)).not.toContain("login.example.org");
  expect(JSON.stringify(visible.body)).not.toContain(next.body.runId);
  expect(await getDb().select().from(runs)).toHaveLength(0);
  const replacement = (await rotate()).body.token as string;
  expect((await report(token, { status: "started" })).status).toBe(401);
  await request("PUT", path, { userId, body: { ...input, enabled: false } });
  expect((await report(replacement, { status: "started" })).status).toBe(401);
  await request("PUT", path, { userId, body: input });
  expect((await report(replacement, { status: "started" })).status).toBe(200);
  await request("PUT", path, { userId, body: { ...input, monitoring: null } });
  await request("PUT", path, { userId, body: input });
  expect((await report(replacement, { status: "started" })).status).toBe(401);
});

it.each([true, false])(
  "catches an absent completion even when the script never starts (started %s)",
  async (started) => {
    const { userId, token, view } = await setup();
    const deadline = new Date((await view()).preparation.deadline as string);
    if (started) await report(token, { status: "started" });
    await checkDeadlines(getDb(), deadline);
    await checkAlerts(getDb(), deadline);
    const dashboard = (await request("GET", "/api/v1/dashboard", { userId })).body;
    expect(dashboard.sources[0]).toMatchObject({
      status: "never",
      preparation: { status: "overdue" },
      deliveries: { preparation: { problem: "overdue" } },
    });
    expect(dashboard.attention).toContainEqual(
      expect.objectContaining({ message: expect.stringMatching(/No direct alerts/), level: "error" }),
    );
  },
);

it("retains a failed report through a fast retry until the alert worker sees it", async () => {
  const { token, view } = await setup();
  for (const status of ["failed", "succeeded"]) {
    const start = await report(token, { status: "started" });
    await report(token, { status, runId: start.body.runId });
  }
  await checkAlerts(getDb());
  expect(await view()).toMatchObject({
    preparation: { status: "succeeded" },
    deliveries: { preparation: { problem: "failed" } },
  });
  await checkAlerts(getDb());
  expect((await view()).deliveries.preparation.problem).toBeNull();
});

it("covers one local deadline per success, including after a late retry", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date(2026, 11, 20, 2, 15));
    const { token, view } = await setup();
    const complete = async () => {
      const start = await report(token, { status: "started" });
      const result = await report(token, { status: "succeeded", runId: start.body.runId });
      expect(result.status).toBe(200);
    };
    await complete();
    await complete();
    const tomorrow = new Date(2026, 11, 21, 2, 25);
    expect((await view()).preparation.deadline).toBe(tomorrow.toISOString());
    vi.setSystemTime(tomorrow);
    await checkDeadlines(getDb(), tomorrow);
    await checkAlerts(getDb());
    expect((await view()).preparation.status).toBe("overdue");
    vi.setSystemTime(new Date(2026, 11, 21, 2, 30));
    await complete();
    expect((await view()).preparation).toMatchObject({
      status: "succeeded",
      problem: null,
      deadline: new Date(2026, 11, 22, 2, 25).toISOString(),
    });
  } finally {
    vi.useRealTimers();
  }
});
