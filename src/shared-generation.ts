import { cacheGenerated, type Generated, hasGenerated, pack } from './generate';
import type { Backend } from './store';

const kept = 32;

export async function initializeGenerated(query: Backend['query']) {
  await query(`CREATE TABLE IF NOT EXISTS generated (
    project TEXT NOT NULL, identity TEXT NOT NULL, payload TEXT NOT NULL,
    used_at TIMESTAMPTZ NOT NULL, PRIMARY KEY (project, identity)
  )`);
}

/** Lets a worker read the poster's declarations: generating them again can outlast the jobs. */
export async function shareGenerated(backend: Backend, project: string, generated?: Generated) {
  if (!generated) return;
  const { identity, files } = generated;
  const known = await backend.query(
    'UPDATE generated SET used_at = clock_timestamp() WHERE project = ? AND identity = ? RETURNING identity',
    project,
    identity,
  );
  if (known.length) return;
  const payload = pack(JSON.stringify(files)).toString('base64');
  await backend.query(
    `INSERT INTO generated (project, identity, payload, used_at)
     VALUES (?, ?, ?, clock_timestamp()) ON CONFLICT DO NOTHING`,
    project,
    identity,
    payload,
  );
  await backend.query(
    `DELETE FROM generated WHERE project = ? AND identity NOT IN
     (SELECT identity FROM generated WHERE project = ? ORDER BY used_at DESC LIMIT ${kept})`,
    project,
    project,
  );
}

/** Fills this host's cache; the worker still computes its own identity before using the entry. */
export async function fetchGenerated(backend: Backend, project: string, identity: string) {
  if (hasGenerated(identity)) return;
  const [row] = await backend.query<{ payload: string }>(
    'SELECT payload FROM generated WHERE project = ? AND identity = ?',
    project,
    identity,
  );
  if (!row) return;
  let content: string;
  try {
    content = Bun.zstdDecompressSync(Buffer.from(row.payload, 'base64')).toString();
  } catch (error) {
    const entry = `table 'generated', project '${project}', identity '${identity}'`;
    throw new Error(`shared store: ${entry}: ${error}`);
  }
  cacheGenerated(identity, content);
  console.log('work: using the declarations its poster generated');
}
