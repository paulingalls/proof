import type { Query } from './store';

export type Proof = {
  result_id: number | string;
  commit: string;
  host: string;
  finished_at: string;
  red_commit: string | null;
  red_host: string | null;
};

/** Where a red ran: its host, then the platform when the result recorded one. */
export const redHost = (red: string) =>
  `${red}.host || COALESCE(' (' || ${red}.platform || ')', '')`;

export async function lookup(
  project: string,
  task: string,
  key: string,
  query: Query,
  local: boolean,
) {
  const [proof] = await query<Proof>(
    `
      SELECT p.result_id, r."commit", r.host, r.finished_at,
        ${local ? 'COALESCE(red."commit", o.red_commit)' : 'red."commit"'} AS red_commit,
        ${local ? `COALESCE(${redHost('red')}, o.red_host)` : redHost('red')} AS red_host
      FROM proofs p JOIN results r
      ON r.id = p.result_id AND r.project = p.project AND r.task = p.task
      LEFT JOIN contradictions c ON c.project = p.project AND c.task = p.task AND c.key = p.key
        AND c.green_result = p.result_id AND c.deleted_proof = 0
      LEFT JOIN results red ON red.id = c.red_result
      ${local ? 'LEFT JOIN observed_contests o ON o.result_id = p.result_id' : ''}
      WHERE p.project = ? AND p.task = ? AND p.key = ?
    `,
    project,
    task,
    key,
  );
  return proof;
}

/** Results from before platforms were recorded match every platform. */
export async function newestResult(
  project: string,
  task: string,
  key: string,
  platforms: string[],
  query: Query,
) {
  const [result] = await query<{
    outcome: 'green' | 'red';
    commit: string;
    host: string;
    finished_at: string;
  }>(
    `SELECT outcome, "commit", ${redHost('results')} AS host, finished_at FROM results
    WHERE project = ? AND task = ? AND key = ? AND dirty = 0 AND outcome IN ('green', 'red')
      AND (platform IS NULL OR platform IN (${platforms.map(() => '?').join(', ')}))
    ORDER BY finished_at DESC, id DESC LIMIT 1`,
    project,
    task,
    key,
    ...platforms,
  );
  return result;
}
