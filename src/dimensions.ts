type Resolution = { value: string; failure?: never } | { failure: string; value?: never };
const values = new Map<string, Resolution>();
const timeout = 60_000;

export function resetDimensions() {
  values.clear();
}

export function dimension(name: string, command: string) {
  let resolved = values.get(command);
  if (resolved === undefined) {
    const result = Bun.spawnSync(['sh', '-c', command], {
      detached: true,
      timeout,
      killSignal: 'SIGKILL',
    });
    if (result.exitedDueToTimeout) {
      try {
        process.kill(-result.pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
    const value = result.stdout.toString().trim();
    resolved = result.exitedDueToTimeout
      ? { failure: `command timed out after ${timeout / 1000}s` }
      : result.signalCode
        ? { failure: `command killed by ${result.signalCode}` }
        : !result.success
          ? { failure: `command exited ${result.exitCode}` }
          : !value
            ? { failure: 'empty output' }
            : { value };
    values.set(command, resolved);
  }
  return resolved.failure === undefined
    ? { value: resolved.value }
    : { reason: `dimension '${name}': ${resolved.failure}` };
}
