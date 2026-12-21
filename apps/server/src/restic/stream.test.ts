import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXIT, REPOSITORY_LOCKED, startStreamBackup } from "./restic";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn }));

const privateText = "owner@example.org /private/lock token=fixture";
async function fixture() {
  const events = new EventEmitter();
  const child = Object.assign(events, {
    exitCode: null as number | null,
    signalCode: null,
    kill: vi.fn(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new Writable({
      highWaterMark: 1024,
      write(chunk: Buffer, _encoding, done) {
        if (chunk.length < 1024) done();
      },
    }),
  });
  spawn.mockReturnValueOnce(child);
  const backup = await startStreamBackup(
    { url: "unused", accessKeyId: "", secretAccessKey: "", region: "", password: "" },
    { filename: "backup.tar", tag: "source:fixture" },
  );
  function exit(code: number | null) {
    child.exitCode = code;
    child.emit("exit", code);
    // Output may still arrive between exit and close.
    child.stderr.end(privateText);
    child.stdout.end();
    child.emit("close", code);
  }
  function pipeError() {
    child.stdin.emit("error", Object.assign(new Error(privateText), { code: "EPIPE" }));
  }
  return { backup, child, exit, pipeError };
}

describe("stream child lifecycle", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("reports exit 11 at finish without exposing the lock owner", async () => {
    const { backup, exit } = await fixture();
    await backup.write(Buffer.alloc(16));
    const finished = backup.finish();
    exit(EXIT.locked);
    await expect(finished).rejects.toMatchObject({ exitCode: 11, message: REPOSITORY_LOCKED });
    await backup.ended;
  });

  it.each([EXIT.locked, EXIT.wrongPassword, EXIT.noRepository, 1])(
    "prefers exit %i over an earlier EPIPE on a blocked write",
    async (code) => {
      vi.useFakeTimers();
      const { backup, child, exit, pipeError } = await fixture();
      const writing = backup.write(Buffer.alloc(1024 * 1024));
      expect(child.stdin.writableNeedDrain).toBe(true);
      pipeError();
      await vi.advanceTimersByTimeAsync(1_900);
      expect(child.kill).not.toHaveBeenCalled();
      exit(code);
      await expect(writing).rejects.toMatchObject({
        exitCode: code,
        message: code === 11 ? REPOSITORY_LOCKED : expect.not.stringMatching(/locked|fixture|private|owner/),
      });
      await backup.ended;
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("bounds an independent pipe failure and reaps a child ignoring SIGINT", async () => {
    vi.useFakeTimers();
    const { backup, child, exit, pipeError } = await fixture();
    const writing = backup.write(Buffer.alloc(2048));
    pipeError();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(child.kill.mock.calls).toEqual([["SIGINT"], ["SIGKILL"]]);
    exit(null);
    await expect(writing).rejects.toMatchObject({
      exitCode: null,
      message: "The connection to restic broke during the upload",
    });
    await backup.ended;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("wakes a blocked writer on exit without drain, even when aborted twice", async () => {
    const { backup, child, exit } = await fixture();
    const writing = backup.write(Buffer.alloc(2048));
    backup.abort();
    backup.abort();
    expect(child.stdin.writableEnded).toBe(false);
    exit(EXIT.interrupted);
    await expect(writing).rejects.toMatchObject({ exitCode: 130 });
    expect(child.kill).toHaveBeenCalledTimes(1);
    await backup.ended;
  });

  it("keeps a failed spawn separate from lock contention", async () => {
    const { backup, child, exit } = await fixture();
    child.emit("error", new Error(privateText));
    exit(-2);
    await expect(backup.finish()).rejects.toMatchObject({
      exitCode: null,
      message: "restic could not start",
    });
  });

  it("does not count an incomplete archive as a successful backup", async () => {
    const { backup, child, exit } = await fixture();
    const finished = backup.finish();
    child.stdout.write(JSON.stringify({ message_type: "summary", snapshot_id: "a".repeat(64) }));
    exit(EXIT.incomplete);
    await expect(finished).rejects.toMatchObject({
      exitCode: EXIT.incomplete,
      message: expect.stringMatching(/incomplete archive/),
    });
  });

  it("refuses lock replay when the child also reported a snapshot", async () => {
    const { backup, child, exit } = await fixture();
    const finished = backup.finish();
    child.stdout.write(JSON.stringify({ message_type: "summary", snapshot_id: "a".repeat(64) }));
    exit(EXIT.locked);
    await expect(finished).rejects.toMatchObject({
      exitCode: null,
      message: expect.stringMatching(/Check snapshots/),
    });
  });
});
