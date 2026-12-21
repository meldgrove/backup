import { REPOSITORY_LOCKED } from "../restic/restic";

export const AGENT_PICKUP_MS = 2 * 3_600_000;
export const LOCK_RETRY_WINDOW_MS = 10 * 60_000;
export const LOCK_PENDING = "The backup repository is locked. Waiting for one fresh upload.";
export const LOCK_EXHAUSTED = `${REPOSITORY_LOCKED} The retry also failed.`;
export const LOCK_EXPIRED = `${REPOSITORY_LOCKED} The retry pickup deadline passed.`;
export const SAVE_UNCERTAIN =
  "The snapshot save was interrupted. Check the source’s snapshots before retrying.";

/** These are our own run outcomes. Only a confirmed restic exit 11 sets them. */
export function lockProblem(error: string | null) {
  return (
    error === REPOSITORY_LOCKED ||
    error === LOCK_PENDING ||
    error === LOCK_EXHAUSTED ||
    error === LOCK_EXPIRED
  );
}

export function pickupDeadline(run: { queuedAt: Date; lockRetryAt: Date | null }) {
  const deadline = run.queuedAt.getTime() + AGENT_PICKUP_MS;
  return run.lockRetryAt ? Math.min(deadline, run.lockRetryAt.getTime() + LOCK_RETRY_WINDOW_MS) : deadline;
}
