import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { statePath } from './config';
import type { Provider, Task } from './declarations';
import type { PostedLog } from './job-logs';
import { type LogResult, logSuffix, logTail } from './logs';
import {
  providerProcessEnv,
  recordProvider,
  removeProviderRecord,
  STOP_TIMEOUT,
} from './provider-records';

export const BASE_ENV = ['PATH', 'HOME', 'TMPDIR'];
const CHANNEL = 'PROOF_PROVIDER_ENV';
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type ProviderEnvironment = {
  env: NodeJS.ProcessEnv;
  accept: () => string | undefined;
};

type StartResult = LogResult & { ready: boolean; code: number; problem?: string };

type Attempt = {
  name: string;
  slot?: number;
  env: Record<string, string>;
  declaration: Provider;
  ready: boolean;
  settled: boolean;
  failure?: LogResult & { code?: number; problem?: string };
  stopped: boolean;
  record?: string;
  starting: Promise<boolean>;
  stopping?: Promise<void>;
};

export class Providers {
  private readonly attempts = new Map<string, Map<number | undefined, Attempt>>();

  private readonly blocked = new Map<string, Set<string>>();

  constructor(
    private readonly execute: (
      command: string,
      cleanup: boolean,
      name: string,
      limit: number,
      environment?: ProviderEnvironment,
    ) => Promise<StartResult>,
    private readonly report: (message: string) => void,
    private readonly tasks: () => Iterable<Task>,
    private readonly initial: Map<string, Provider>,
  ) {}

  attempted(needs: string[]) {
    return needs.some((name) => this.attempts.has(name));
  }

  private instances() {
    return [...this.attempts.values()].flatMap((instances) => [...instances.values()]);
  }

  lane(name: string) {
    const provider = this.initial.get(name);
    if (!provider) throw new Error(`unknown provider '${name}' at run entry`);
    return provider.lane;
  }

  instanceKey(name: string, slot?: number) {
    return `${name}:${this.instanceSlot(name, slot) ?? ''}`;
  }

  released?: (name: string, slot?: number) => void;

  private instanceSlot(name: string, slot?: number) {
    return this.lane(name) === undefined ? undefined : slot;
  }

  attemptedInstance(name: string, slot?: number) {
    const attempt = this.attempts.get(name)?.get(this.instanceSlot(name, slot));
    return attempt !== undefined && !attempt.stopped;
  }

  stopping(name: string, slot?: number) {
    return this.attempts.get(name)?.get(this.instanceSlot(name, slot))?.stopping !== undefined;
  }

  settled(name: string, slot?: number) {
    const attempt = this.attempts.get(name)?.get(this.instanceSlot(name, slot));
    return attempt?.settled === true && !attempt.stopped;
  }

  live() {
    return this.instances().some((attempt) => !attempt.stopped);
  }

  async start(name: string, declaration: Provider, slot?: number) {
    slot = this.instanceSlot(name, slot);
    const instances = this.attempts.get(name) ?? new Map<number | undefined, Attempt>();
    const previous = instances.get(slot);
    if (previous && !previous.stopped) return previous.starting;
    const attempt: Attempt = {
      name,
      slot,
      declaration,
      env: {},
      ready: false,
      settled: false,
      stopped: false,
      starting: Promise.resolve(false),
    };
    this.attempts.set(name, instances);
    instances.set(slot, attempt);
    attempt.starting = this.startAttempt(this.display(attempt), attempt, previous?.stopping);
    return attempt.starting;
  }

  private display(attempt: Attempt) {
    return attempt.slot === undefined ? attempt.name : `${attempt.name}[${attempt.slot}]`;
  }

  private async startAttempt(name: string, attempt: Attempt, stopping?: Promise<void>) {
    let directory: string | undefined;
    try {
      await stopping;
      let path: string;
      try {
        directory = mkdtempSync(join(resolve(statePath()), 'provider-env-'));
        path = join(directory, 'env');
        closeSync(openSync(path, 'wx', 0o600));
      } catch {
        attempt.failure = { problem: 'cannot create environment channel' };
        return false;
      }
      if (attempt.declaration.stop)
        attempt.record = recordProvider(name, attempt.declaration.stop, attempt.slot);
      const limit = attempt.declaration.startTimeout ?? 2700;
      const result = await this.execute(attempt.declaration.start, false, name, limit, {
        env: { ...providerProcessEnv(process.pid, attempt.slot), [CHANNEL]: path },
        accept: () => this.accept(attempt.name, attempt, path),
      });
      attempt.ready = result.ready;
      if (!result.ready) attempt.failure = result;
      else if (result.error) this.report(`provider '${name}' start ready${logSuffix(result)}`);
      return result.ready;
    } finally {
      attempt.settled = true;
      if (directory) rmSync(directory, { recursive: true, force: true });
    }
  }

  blockedBy(id: string, needs: string[], slot?: number, exhausted = false) {
    const names: string[] = [];
    let retained: PostedLog = {};
    for (const name of needs) {
      const instances = this.attempts.get(name);
      const failed = [...(instances?.values() ?? [])].find(
        (attempt) =>
          attempt.failure && (exhausted || attempt.slot === this.instanceSlot(name, slot)),
      );
      if (!failed) continue;
      const tasks = this.blocked.get(name) ?? new Set<string>();
      tasks.add(id);
      this.blocked.set(name, tasks);
      names.push(
        `provider '${exhausted ? name : this.display(failed)}'${failed.failure?.problem ? ` (${failed.failure.problem})` : ''}`,
      );
      if (!retained.heading && failed.failure)
        retained = {
          heading: this.startFailure(failed, failed.failure),
          path: failed.failure.path,
          error: failed.failure.error,
        };
    }
    return { reason: names.length ? `; blocked by ${names.join(', ')}` : '', retained };
  }

  private startFailure(attempt: Attempt, failure: NonNullable<Attempt['failure']>) {
    return `provider '${this.display(attempt)}' start failed: ${failure.problem ?? `exit ${failure.code}`}`;
  }

  failures() {
    const lines: string[] = [];
    for (const [name, instances] of this.attempts) {
      const failed = [...instances.values()].filter((attempt) => attempt.failure);
      if (!failed.length) continue;
      lines.push(`provider '${name}': ${this.blocked.get(name)?.size ?? 0} tasks blocked`);
      for (const attempt of failed) {
        const failure = attempt.failure;
        if (!failure) continue;
        lines.push(`${this.startFailure(attempt, failure)}${logSuffix(failure)}`);
        if (failure.path) lines.push(...logTail(failure.path));
      }
    }
    return lines;
  }

  private accept(provider: string, attempt: Attempt, path: string): string | undefined {
    let content: string;
    try {
      content = readFileSync(path, 'utf8');
    } catch {
      return 'cannot read environment channel';
    }
    const lines = content === '' ? [] : content.split('\n');
    if (lines.at(-1) === '') lines.pop();
    const env: Record<string, string> = Object.create(null);
    const tasks = [...this.tasks()].filter((task) => task.needs?.includes(provider));
    for (const [index, line] of lines.entries()) {
      const equals = line.indexOf('=');
      const name = line.slice(0, equals);
      const where = `environment line ${index + 1}`;
      if (equals < 0 || !NAME.test(name)) return `${where}: invalid name`;
      const named = `${where} '${name}'`;
      if (
        [...BASE_ENV, CHANNEL, 'PROOF_LANE_SLOT', 'PROOF_RUN_PID', 'PROOF_DECLARATIONS'].includes(
          name,
        )
      )
        return `${named}: reserved name`;
      if (Object.hasOwn(env, name)) return `${named}: duplicate name`;
      // Bun's spawn error includes the value when an environment string contains NUL.
      if (line.includes('\0')) return `${named}: NUL is not allowed`;
      for (const task of tasks) {
        if (task.env?.includes(name)) return `${named}: conflicts with declared env`;
        for (const other of task.needs ?? []) {
          if (
            other !== provider &&
            [...(this.attempts.get(other)?.values() ?? [])].some((instance) =>
              Object.hasOwn(instance.env, name),
            )
          )
            return `${named}: conflicts with provider '${other}'`;
        }
      }
      env[name] = line.slice(equals + 1);
    }
    attempt.env = env;
  }

  environment(needs: string[], slot?: number) {
    const env: Record<string, string> = Object.create(null);
    for (const name of needs) {
      if (!this.ready(name, slot)) throw new Error(`provider '${name}' is not ready`);
      Object.assign(env, this.attempts.get(name)?.get(this.instanceSlot(name, slot))?.env);
    }
    return env;
  }

  ready(name: string, slot?: number) {
    const attempt = this.attempts.get(name)?.get(this.instanceSlot(name, slot));
    if (!attempt || attempt.stopped)
      throw new Error(`provider '${name}' is ${attempt ? 'already stopped' : 'not started'}`);
    return attempt.ready;
  }

  canStop(keep: (name: string, slot?: number) => boolean) {
    return this.instances().some(
      (attempt) => !attempt.stopped && !keep(attempt.name, attempt.slot),
    );
  }

  async stopExcept(keep: (name: string, slot?: number) => boolean) {
    for (const attempt of this.instances()) {
      if (attempt.stopped || keep(attempt.name, attempt.slot)) continue;
      attempt.stopped = true;
      attempt.stopping = this.stop(attempt).finally(() => {
        this.released?.(attempt.name, attempt.slot);
        attempt.stopping = undefined;
      });
      await attempt.stopping;
    }
  }

  private async stop(attempt: Attempt) {
    if (!attempt.declaration.stop) return;
    const name = this.display(attempt);
    try {
      const result = await this.execute(attempt.declaration.stop, true, name, STOP_TIMEOUT, {
        env: providerProcessEnv(process.pid, attempt.slot),
        accept: () => undefined,
      });
      if (!result.ready) this.report(`provider '${name}' stop failed`);
    } catch (error) {
      this.report(`provider '${name}' stop failed: ${error}`);
    } finally {
      removeProviderRecord(attempt.record);
    }
  }

  async drain() {
    await this.stopExcept(() => false);
    await Promise.all(this.instances().map((attempt) => attempt.stopping));
  }
}
