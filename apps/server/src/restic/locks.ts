import pg from "pg";
import { connectionOptions } from "../db/client";
import { removeStaleLocks, ResticError, resticFailure, type Repository } from "./restic";

/** One unlock per overlapping group in this process. A separate PostgreSQL
 * session serializes unlocks with the other role, without holding the claim
 * transaction, a pooled connection or a lock during the backup itself. */
const pending = new Map<string, Promise<string>>();

async function cleanup(repository: Repository, signal: AbortSignal): Promise<string> {
  const client = new pg.Client({ ...connectionOptions(), statement_timeout: 120_000 });
  const disconnected = new AbortController();
  client.on("error", () => disconnected.abort());
  const timeout = AbortSignal.timeout(120_000);
  const stop = AbortSignal.any([signal, timeout, disconnected.signal]);
  const close = () => void client.end().catch(() => undefined);
  try {
    await client.connect();
    stop.throwIfAborted();
    stop.addEventListener("abort", close, { once: true });
    await client.query("select pg_advisory_lock(hashtext('backups.unlock'))");
    stop.removeEventListener("abort", close);
    stop.throwIfAborted();
    const removed = await removeStaleLocks(repository, stop);
    return removed
      ? `Removed ${removed} stale lock(s) from the repository`
      : "No stale repository locks found";
  } catch (error) {
    const reason = timeout.aborted
      ? "timed out"
      : signal.aborted
        ? "stopped"
        : error instanceof ResticError
          ? error.exitCode === null
            ? "restic could not start"
            : resticFailure(error.exitCode)
          : "could not coordinate the check";
    return `Stale lock check failed (${reason}). Continuing with normal repository locking.`;
  } finally {
    stop.removeEventListener("abort", close);
    await client.end().catch(() => undefined);
  }
}

export function clearStaleLocks(repository: Repository, signal: AbortSignal): Promise<string> {
  const current = pending.get(repository.url);
  if (current) {
    // A worker joining web's check can still be cancelled independently.
    const stopped = Promise.withResolvers<string>();
    const cancel = () => stopped.resolve("Stale lock check interrupted");
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
    return Promise.race([current, stopped.promise]).finally(() =>
      signal.removeEventListener("abort", cancel),
    );
  }
  const check = cleanup(repository, signal).finally(() => pending.delete(repository.url));
  pending.set(repository.url, check);
  return check;
}
