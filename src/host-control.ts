import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { statePath } from './config';

export type HostAction = 'drain' | 'stop' | 'start';
type Address = { port: number; token: string };

const file = () => join(statePath(), 'host-control.json');
function address(): Address | undefined {
  try {
    return JSON.parse(readFileSync(file(), 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Loopback TCP: a state path can be longer than a Unix socket's name may be. */
export function listen(act: (action: HostAction, names: string[]) => Promise<string>) {
  const token = crypto.randomUUID();
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    // A drain lasts as long as the longest running task.
    idleTimeout: 0,
    async fetch(request) {
      if (request.headers.get('authorization') !== token) return new Response('', { status: 403 });
      if (request.method === 'GET') return new Response('');
      const { action, names } = (await request.json()) as { action: HostAction; names: string[] };
      try {
        return new Response(await act(action, names));
      } catch (error) {
        return new Response((error as Error).message, { status: 409 });
      }
    },
  });
  mkdirSync(statePath(), { recursive: true });
  const partial = `${file()}.${process.pid}`;
  writeFileSync(partial, JSON.stringify({ port: server.port, token }), { mode: 0o600 });
  renameSync(partial, file());
  return async () => {
    if (address()?.token === token) rmSync(file(), { force: true });
    await server.stop();
  };
}

/** A second host would take the control file, and remove it when it stops. */
export async function refuseSecondHost() {
  const host = address();
  const answer =
    host &&
    (await fetch(`http://127.0.0.1:${host.port}`, {
      headers: { authorization: host.token },
    }).catch(() => undefined));
  if (answer?.ok)
    throw new Error(
      `a proof host is already running here (${file()}); use proof host --drain, --stop or --start`,
    );
}

export async function ask(action: HostAction, names: string[]) {
  const host = address();
  let response: Response | undefined;
  if (host)
    try {
      response = await fetch(`http://127.0.0.1:${host.port}`, {
        method: 'POST',
        headers: { authorization: host.token },
        body: JSON.stringify({ action, names }),
        // Bun otherwise gives up after five minutes.
        timeout: false,
      } as RequestInit);
    } catch (error) {
      if ((error as { code?: string }).code !== 'ConnectionRefused') throw error;
    }
  // Another program may have taken a dead host's port.
  if (!response || response.status === 403)
    throw new Error(`no proof host with this command is running (${file()})`);
  const text = await response.text();
  if (!response.ok) throw new Error(text);
  return text;
}
