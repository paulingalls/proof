import type { Query } from './store';

export type HostUsage = {
  host: string;
  reasons: { reason: string; minutes: number }[];
  reasonMinutes: number;
  busyCores: number;
  cpus: number;
  idleWhileWaitingMinutes: number;
  waitingMinutes: number;
  judgedMinutes: number;
  judgedWaitingMinutes: number;
  coveredMinutes: number;
  coverage: number;
};
type QueueUsage = {
  median: number;
  p90: number;
  peak: number;
  coveredMinutes: number;
  coverage: number;
};

export async function hostUsage(query: Query, start: Date, end: Date) {
  const [row] = await query<{ hosts: HostUsage[]; queue: QueueUsage | null }>(
    `WITH bounds AS (SELECT date_trunc('minute', ?::timestamptz) AS start,
       date_trunc('minute', ?::timestamptz) AS stop),
     samples AS (SELECT h.* FROM host_minutes h, bounds w WHERE minute BETWEEN w.start AND w.stop),
     reasons AS (SELECT host, reason, count(*)::int AS minutes
       FROM samples CROSS JOIN LATERAL jsonb_object_keys(hold_reasons) reason GROUP BY host, reason),
     span AS (SELECT extract(epoch FROM (stop - start)) / 60 + 1 AS minutes FROM bounds),
     hosts AS (SELECT host,
       coalesce((SELECT json_agg(r ORDER BY minutes DESC, reason) FROM
         (SELECT reason, minutes FROM reasons r WHERE r.host = samples.host) r), '[]'::json) AS reasons,
       count(hold_reasons)::int AS "reasonMinutes", avg(busy) AS "busyCores", avg(cpus) AS cpus,
       count(*) FILTER (WHERE idle_while_waiting)::int AS "idleWhileWaitingMinutes",
       count(idle_while_waiting)::int AS "judgedMinutes",
       count(idle_while_waiting) FILTER (WHERE waiting)::int AS "judgedWaitingMinutes",
       count(*) FILTER (WHERE waiting)::int AS "waitingMinutes", count(*)::int AS "coveredMinutes",
       100.0 * count(*) / (SELECT minutes FROM span) AS coverage
       FROM samples GROUP BY host ORDER BY host),
     depths AS (SELECT DISTINCT ON (minute) depth FROM samples ORDER BY minute, observed_at, host),
     queue AS (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY depth) AS median,
       percentile_cont(0.9) WITHIN GROUP (ORDER BY depth) AS p90, max(depth) AS peak,
       count(*)::int AS "coveredMinutes", 100.0 * count(*) / (SELECT minutes FROM span) AS coverage
       FROM depths HAVING count(*) > 0)
     SELECT coalesce((SELECT json_agg(hosts ORDER BY host) FROM hosts), '[]'::json) AS hosts,
       (SELECT row_to_json(queue) FROM queue) AS queue`,
    start.toISOString(),
    end.toISOString(),
  );
  return row;
}
