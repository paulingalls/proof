import { addUsage, checkClone, hostAdd, launch, type Worker, workers } from './host-add';
import { ask, type HostAction, listen, refuseSecondHost } from './host-control';

export const hostUsage = `usage: proof host [--drain | --stop | --start [<worker>...]]\n       ${addUsage}`;
function quietNow(entry: Worker) {
  const date = new Date();
  const now = date.getHours() * 60 + date.getMinutes();
  return entry.quiet.find(({ from, to }) =>
    from < to ? now >= from && now < to : now >= from || now < to,
  );
}

async function lines(stream: ReadableStream<Uint8Array>, name: string, output: NodeJS.WriteStream) {
  let pending = '';
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    pending += decoder.decode(chunk, { stream: true });
    let end = pending.indexOf('\n');
    while (end >= 0) {
      output.write(`[${name}] ${pending.slice(0, end)}\n`);
      pending = pending.slice(end + 1);
      end = pending.indexOf('\n');
    }
  }
  pending += decoder.decode();
  if (pending) output.write(`[${name}] ${pending}\n`);
}

export async function host(args: string[]) {
  if (args[0] === 'add') return hostAdd(args.slice(1));
  if (args.length) {
    const action = /^--(drain|stop|start)$/.exec(args[0] as string)?.[1] as HostAction | undefined;
    const names = args.slice(1);
    if (!action || names.some((name) => name.startsWith('-'))) throw new Error(hostUsage);
    console.log(await ask(action, names));
    return 0;
  }
  const entries = workers();
  await refuseSecondHost();
  let interrupted = 0;
  let leaving = false;
  const live = new Set<ReturnType<typeof Bun.spawn>>();
  const running = new Map<string, ReturnType<typeof Bun.spawn>>();
  const draining = new Set<ReturnType<typeof Bun.spawn>>();
  const stopped = new Set<string>();
  const waits = new Set<() => void>();
  function stop(code: number) {
    if (interrupted) return;
    interrupted = code;
    for (const wake of waits) wake();
    for (const child of live) child.kill('SIGTERM');
  }
  const onTerm = () => stop(143);
  const onInt = () => stop(130);
  process.on('SIGTERM', onTerm);
  process.on('SIGINT', onInt);
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        waits.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      waits.add(wake);
    });
  async function act(action: HostAction, names: string[]) {
    const known = entries.map(({ name }) => name);
    const unknown = names.filter((name) => !known.includes(name));
    if (unknown.length)
      throw new Error(`unknown worker '${unknown.join("', '")}'; workers: ${known.join(', ')}`);
    const chosen = names.length ? [...new Set(names)] : known;
    if (action === 'start') {
      const started = chosen.filter((name) => stopped.delete(name));
      for (const wake of waits) wake();
      return started.length ? `started: ${started.join(', ')}` : 'no stopped worker to start';
    }
    if (action === 'stop') for (const name of chosen) stopped.add(name);
    if (action === 'drain' && !names.length) {
      leaving = true;
      for (const wake of waits) wake();
    }
    await Promise.all(
      chosen.map(async (name) => {
        const child = running.get(name);
        if (!child) return;
        // One signal is enough, however many callers wait for it.
        if (!draining.has(child)) {
          draining.add(child);
          child.kill('SIGUSR2');
          console.error(`[${name}] draining`);
        }
        await child.exited;
      }),
    );
    const after = leaving
      ? 'the host is exiting'
      : action === 'stop'
        ? 'stopped until proof host --start or a host restart'
        : 'starting again';
    return `drained: ${chosen.join(', ')}; ${after}`;
  }
  async function supervise(entry: Worker) {
    let failures = 0;
    const startsQuiet = quietNow(entry);
    if (startsQuiet) console.error(`[${entry.name}] quiet until ${startsQuiet.until}`);
    while (!interrupted && !leaving) {
      // The clock is read again each time: one long timer would drift over sleep and clock changes.
      if (quietNow(entry) || stopped.has(entry.name)) {
        await pause(5000);
        continue;
      }
      const started = performance.now();
      let status: string;
      let drained = false;
      let problem = '';
      try {
        let command: ReturnType<typeof launch>;
        try {
          checkClone(entry.path);
          command = launch(entry.path);
        } catch (error) {
          problem = (error as Error).message;
          throw error;
        }
        const child = Bun.spawn([...command, ...(entry.fresh ? ['--fresh'] : [])], {
          cwd: entry.path,
          env: { ...process.env, ...entry.env, PROOF_HOST_PID: String(process.pid) },
          stdin: 'ignore',
          stdout: 'pipe',
          stderr: 'pipe',
        });
        live.add(child);
        running.set(entry.name, child);
        const watch = setInterval(() => {
          // Leaving `live` keeps a host stop from sending a second signal, which kills tasks.
          if (quietNow(entry) && live.delete(child)) child.kill('SIGTERM');
        }, 5000);
        try {
          await Promise.all([
            lines(child.stdout, entry.name, process.stdout),
            lines(child.stderr, entry.name, process.stderr),
            child.exited,
          ]);
          status = child.signalCode ? `signal ${child.signalCode}` : `exit ${child.exitCode}`;
        } finally {
          clearInterval(watch);
          live.delete(child);
          running.delete(entry.name);
          drained = draining.delete(child);
        }
      } catch {
        // Spawn errors can contain environment values; report only the worker and operation.
        status = `launch failed: ${problem || 'check clone and installed proof'}`;
      }
      if (drained && !interrupted) {
        failures = 0;
        const next = leaving || stopped.has(entry.name) ? 'stopped' : 'starting again';
        console.error(`[${entry.name}] ${status}; drained, ${next}`);
        continue;
      }
      const quiet = quietNow(entry);
      if (quiet && !interrupted) {
        failures = 0;
        console.error(`[${entry.name}] ${status}; quiet until ${quiet.until}`);
        continue;
      }
      const sustained = performance.now() - started >= 30_000;
      failures = sustained ? 0 : failures + 1;
      const delay = sustained ? 0 : Math.min(30, 2 ** Math.min(failures - 1, 5));
      console.error(
        `[${entry.name}] ${status}; ${interrupted || leaving ? 'stopped' : `restart in ${delay} seconds`}`,
      );
      if (!interrupted && !leaving && delay) await pause(delay * 1000);
    }
  }
  const close = listen(act);
  try {
    await Promise.all(entries.map(supervise));
  } finally {
    await close();
    process.off('SIGTERM', onTerm);
    process.off('SIGINT', onInt);
  }
  return interrupted;
}
