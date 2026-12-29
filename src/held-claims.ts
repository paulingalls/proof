import { hostname } from 'node:os';
import type { Task } from './declarations';
import { prepareJobTail } from './job-logs';
import { type Job, type Jobs, LostClaim, leaseSeconds, renewalMilliseconds } from './jobs';
import { UnreachableStore } from './postgres';
import type { TaskResult } from './run-task';

export function heldClaims({
  registry,
  reopen,
  fresh,
  logs,
  declined,
  failed,
  verifyKey = false,
  inactive = () => false,
  stopping = () => false,
  unavailable,
}: {
  registry: () => Jobs;
  reopen: () => Promise<void>;
  fresh: boolean;
  logs: (task: string) => Task['logs'];
  declined: (id: string) => void;
  failed: () => void;
  verifyKey?: boolean;
  inactive?: () => boolean;
  /** Work cut short by a stop goes back to the queue instead of finishing incomplete. */
  stopping?: () => boolean;
  unavailable?: (error: UnreachableStore) => void;
}) {
  const held = new Map<string, string>();
  let recoveryDeadline: number | undefined;
  let closing = false;
  let renewalTimer: ReturnType<typeof setInterval> | undefined;
  let renewing: Promise<void> | undefined;
  let renewalFailure: unknown;
  let renewalWarning = '';
  let renewedAt: number | undefined;
  const expiry = new AbortController();
  function takeover(id: string) {
    if (held.delete(id))
      console.error(
        `job ${id}: another worker took it over; its result stays ${fresh ? 'a fresh' : 'an ordinary'} result`,
      );
  }
  async function renew() {
    const claims = [...held];
    const started = Date.now();
    if (!claims.length) renewedAt = undefined;
    try {
      if (inactive() || !claims.length) return;
      const renewed = await registry().renew(claims);
      renewedAt = started;
      renewalWarning = '';
      for (const [id, token] of claims)
        if (!renewed.has(id) && held.get(id) === token) takeover(id);
    } catch (error) {
      if (error instanceof UnreachableStore && unavailable) return unavailable(error);
      const message = error instanceof Error ? error.message : String(error);
      if (!renewalWarning)
        console.error(`renewal unavailable; retaining claims and retrying: ${message}`);
      renewalWarning = message;
    }
  }
  function startRenewal() {
    renewedAt ??= Date.now();
    if (closing || inactive() || renewalTimer) return;
    renewalTimer = setInterval(() => {
      if (
        !inactive() &&
        held.size &&
        Date.now() - (renewedAt as number) >= leaseSeconds * 1000 - renewalMilliseconds
      ) {
        renewalFailure = new Error(
          `held jobs ${[...held.keys()].join(', ')}: no renewal within ${leaseSeconds}s lease: ${renewalWarning || 'renewal still in flight'}`,
        );
        held.clear();
        expiry.abort(renewalFailure);
      }
      if (!renewing && !expiry.signal.aborted)
        renewing = renew().finally(() => {
          renewing = undefined;
        });
    }, renewalMilliseconds);
  }
  async function stopRenewal() {
    clearInterval(renewalTimer);
    renewalTimer = undefined;
    await renewing;
  }
  async function release(id: string) {
    if (inactive()) return false;
    const token = held.get(id);
    if (!token) throw new Error(`missing held claim for job ${id}`);
    const deadline = recoveryDeadline ?? Date.now() + 30_000;
    let failure: UnreachableStore | undefined;
    do {
      try {
        if (failure) {
          await stopRenewal();
          await reopen();
          startRenewal();
        }
        await registry().release(id, token);
        held.delete(id);
        recoveryDeadline = undefined;
        return true;
      } catch (error) {
        if (error instanceof LostClaim) {
          takeover(error.id);
          recoveryDeadline = undefined;
          return false;
        }
        if (!(error instanceof UnreachableStore)) throw error;
        if (unavailable) {
          unavailable(error);
          return false;
        }
        const changed = failure?.message !== error.message;
        failure = error;
        recoveryDeadline = deadline;
        if (changed)
          console.error(
            `release of job ${id} unavailable; retaining claim and retrying: ${error.message}`,
          );
        await Bun.sleep(250);
      }
    } while (Date.now() < deadline);
    throw new Error(`cannot release held jobs ${[...held.keys()].join(', ')}: ${failure?.message}`);
  }
  async function complete(job: Job, result?: TaskResult) {
    if (inactive() || !held.has(job.id)) return;
    if (verifyKey && result?.key !== job.key) result = undefined;
    const green = result?.proofHost !== undefined;
    const outcome = green
      ? 'green'
      : result?.outcome === 'refused'
        ? 'red'
        : result?.sharing === 'shared' &&
            (result.outcome === 'red' || (result.outcome === 'incomplete' && !stopping()))
          ? result.outcome
          : undefined;
    if (outcome) {
      const host = result?.proofHost ?? hostname();
      try {
        const tail =
          outcome === 'green'
            ? undefined
            : prepareJobTail(job, logs(job.task), await registry().logReaders(), result?.retained);
        await registry().finish(job.id, job.claim_token as string, outcome, host, tail);
      } catch (error) {
        if (error instanceof UnreachableStore && unavailable) {
          unavailable(error);
          return;
        }
        if (!(error instanceof LostClaim)) throw error;
        takeover(error.id);
        return;
      }
      held.delete(job.id);
      console.log(`finished job ${job.id}: ${job.task} ${outcome} on ${host}`);
    } else {
      if (!(await release(job.id))) return;
      declined(job.id);
      console.log(`returned job ${job.id}: ${job.task}; not finished`);
    }
    if (!green && result?.outcome !== 'declined') failed();
  }
  // Release recovery reopens the registry connection; completions must not reopen it concurrently.
  let completing = Promise.resolve();
  return {
    held,
    expired: expiry.signal,
    startRenewal,
    check() {
      if (renewalFailure !== undefined) throw renewalFailure;
    },
    /** Ends the work at the next check, for a failure outside renewal. */
    fail(error: Error) {
      renewalFailure = error;
      console.error(error.message);
    },
    complete(job: Job, result?: TaskResult) {
      completing = completing.then(() => complete(job, result));
      return completing;
    },
    async close() {
      closing = true;
      await stopRenewal();
      if (!inactive()) for (const id of held.keys()) await release(id);
    },
  };
}
