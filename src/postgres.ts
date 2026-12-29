import { SQL } from 'bun';
import { redacted } from './config';
import type { Backend, Query } from './store';

export class UnreachableStore extends Error {}

export function postgres(url: string): Backend {
  const silenceMilliseconds = 45_000;
  const open = () => new SQL(url, { max: 1, connectionTimeout: 2 });
  let sql = open();
  let pending = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new WeakSet<SQL>();
  function answered() {
    clearTimeout(timer);
    // Connection establishment has its own timeout; logged-in sockets can stay silent forever.
    if (pending)
      timer = setTimeout(() => {
        const old = sql;
        expired.add(old);
        sql = open(); // A closed Bun SQL cannot reconnect on the next renewal.
        void old.close({ timeout: 0 }).catch(() => {});
      }, silenceMilliseconds); // Below the renewal lease margin; see docs/commands.md for the measured lock hold.
  }
  const queryFor =
    (connection: Pick<SQL, 'unsafe'>): Query =>
    async <T>(statement: string, ...values: (string | number | null)[]) => {
      let index = 0;
      const text = statement.replaceAll('?', () => `$${++index}`);
      try {
        return (await connection.unsafe(text, values)) as T[];
      } finally {
        answered();
      }
    };
  async function named<T>(work: () => Promise<T>) {
    const pool = sql;
    if (++pending === 1) answered();
    try {
      return await work();
    } catch (error) {
      const failure = error as { code?: string; errno?: string };
      const transport =
        [
          'ERR_POSTGRES_CONNECTION_TIMEOUT',
          'ERR_POSTGRES_CONNECTION_FAILED',
          'ERR_POSTGRES_CONNECTION_REFUSED',
          'ERR_POSTGRES_CONNECTION_CLOSED',
        ].includes(failure.code ?? '') || ['57P01', '57P02', '57P03'].includes(failure.errno ?? '');
      const Failure = transport ? UnreachableStore : Error;
      const message = expired.has(pool)
        ? `no store answer for ${silenceMilliseconds / 1000} seconds; connection closed`
        : error instanceof Error
          ? error.message
          : String(error);
      throw new Failure(`Postgres store ${redacted(url)}: ${message}`);
    } finally {
      pending--;
      answered();
    }
  }
  return {
    remote: true,
    query: (statement, ...values) => named(() => queryFor(sql)(statement, ...values)),
    async transaction(lock, work) {
      return await named(() =>
        sql.begin('isolation level read committed', async (connection) => {
          const query = queryFor(connection);
          await query('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', lock);
          return await work(query);
        }),
      );
    },
    async close() {
      await named(() => sql.close());
    },
  };
}
