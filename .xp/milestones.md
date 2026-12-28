# Milestones

A user-facing goal is measured where users are.

Each Measure is one shell line run from the repository root. It prints the
remaining distance in one line: a cheap read over records or files, never a test
run. A dated source prints its own trend. Candidates are optional discoveries
belonging to this goal; start the next slate there.

## Run only what might fail
Goal: Paul: "only running what actually needs to run after a change, nothing extra"; 99% is fine, and wasted test time is a defect (docs/2026-10-30-proof-requirements.md §1).
Measure: sqlite3 -readonly ~/.local/state/proof/proof.db "WITH r AS (SELECT project, task, \"commit\" c, seconds/3600.0 h, finished_at < strftime('%Y-%m-%dT%H:%M:%SZ','now','-7 days') old FROM results x WHERE project IN ('divineruin','legacy') AND dirty=0 AND finished_at >= strftime('%Y-%m-%dT%H:%M:%SZ','now','-14 days') AND NOT EXISTS (SELECT 1 FROM results g WHERE g.project=x.project AND g.task=x.task AND g.key=x.key AND g.id<x.id AND g.outcome='green' AND g.dirty=0)), b AS (SELECT project, old, sum(h) h, count(DISTINCT task)>=200 AND sum(task='native-maestro')=0 big FROM r GROUP BY project, old, c), p AS (SELECT project, old, sum(big)||' ('||round(sum(big*h),1)||' of '||round(sum(h),1)||' h)' t FROM b GROUP BY 1,2) SELECT 'runs of 200+ unproven tasks, 7d: '||group_concat(project||' '||t||', previous 7d '||coalesce((SELECT t FROM p q WHERE q.project=p.project AND q.old=1),'none'),'; ') FROM p WHERE old=0"
Counts one commit's newly keyed tasks; repeats of a clean green (the nightly's `--fresh`) and dirty runs stay out, and `native-maestro` marks divineruin's nightly.
Candidates: Python closures (R5), R11 stack reuse and R20 when app-b adopts or `run` is live on app-a; per-host lane locks (design §4.11)

## Overlap without overdraft
Goal: Paul, 2026-12-26: "We are constantly overloading this mac, and the mini, which make it challenging to work on multiple projects at the same time"; a gate must not "starve the CPU and make the tests actually take longer". It holds for any set of hosts a proof user has, not these two. Earlier (#74): "a usable solution that works for multiple projects and doesn't overdraft CPU".
Measure: sqlite3 -readonly ~/.local/state/proof/proof.db "WITH r AS (SELECT project, task, seconds, ntile(10) OVER (PARTITION BY project, task ORDER BY seconds) d FROM results WHERE outcome='green' AND seconds IS NOT NULL AND finished_at >= strftime('%Y-%m-%dT%H:%M:%SZ','now','-7 days')), t AS (SELECT project, count(*) n, sum(seconds) s, max(CASE WHEN d=1 THEN seconds END) fast FROM r GROUP BY project, task HAVING count(*) >= 10), p AS (SELECT project, sum(s) s, sum(n*fast) f FROM t GROUP BY project HAVING sum(s) >= 3600) SELECT 'green task-hours 7d, share above each task''s fast pace: '||group_concat(project||' '||CAST(round(s/3600) AS INT)||' h '||CAST(round(100*(1-f/s)) AS INT)||'%', '; ') FROM p"
The share is time beyond each task's own fastest tenth: what contention costs. The hours are demand, which Run only what might fail owns.
Three causes, 2026-12-26: demand (most hours need not run), placement (each run schedules alone, and a task's cost in cores is unknown, so the whole-host gate never closes: 11-15 busy of 16 at load 41) and capacity (every task runs on the host the agents work on).
Candidates: one scheduler per host that every run asks for a slot, by measured cores per task, replacing the gate; then other hosts as more slots in the same scheduler. Work inside Docker is outside a task's process tree.

## Work goes where there is room
Goal: Paul, 2026-12-27: "there would be a central registry where jobs would be posted and then workers could claim them based on platform support, then report results back to the main registry. Basically a jobs system. And a worker would need to be setup, so have the code etc for each project the worker supports", so that "I could potentially farm some of the non native tests to a linux vm or similar". It holds for any set of hosts a proof user has. Paul, 2026-12-27: not done "until we are efficiently taking advantage of all the compute available to us based on which workers are registered, including adding linux workers"; every proof project moves onto it "so we have a better understanding of each computer's resource usage". Done when all four hold: every live project posts its movable work; a worker claims only what its host has room to start, so workers share one commit's jobs; at least one Linux worker takes jobs; the store shows each registered worker's capacity and use, and no worker holds queued jobs while another has room.
Measure: psql "$(head -1 ~/.config/proof/store)" -v ON_ERROR_STOP=1 -Atc "WITH t AS (SELECT host, sum(seconds)/3600.0 h FROM results WHERE finished_at::timestamptz >= now() - interval '7 days' GROUP BY host), r AS (SELECT DISTINCT r.id, r.host, r.seconds FROM results r JOIN jobs j ON r.project=j.project AND r.task=j.task AND r.key=replace(j.key, 'fresh:', '') AND r.host=j.claim_host AND r.finished_at::timestamptz BETWEEN j.claimed_at::timestamptz AND j.finished_at::timestamptz + interval '5 seconds' WHERE j.outcome IS NOT NULL AND j.finished_at::timestamptz >= now() - interval '7 days' AND r.finished_at::timestamptz >= now() - interval '7 days'), j AS (SELECT host, sum(seconds)/3600.0 h FROM r GROUP BY host), w AS (SELECT replace(host, 'fresh:', '') AS host, string_agg(project||' '||CASE WHEN platform LIKE 'fresh:%' THEN 'fresh ' ELSE '' END||replace(platform, 'fresh:', ''), ', ' ORDER BY project, platform) live, max(capacity) capacity, max(claimed) claimed FROM workers WHERE seen_at > clock_timestamp() - interval '90 seconds' GROUP BY replace(host, 'fresh:', '')), hosts AS (SELECT host FROM t UNION SELECT host FROM j UNION SELECT host FROM w) SELECT coalesce(string_agg(hosts.host||' jobs '||round(coalesce(j.h,0)::numeric,3)||' of '||round(coalesce(t.h,0)::numeric,3)||' task-h 7d; live: '||coalesce(w.live||' '||w.capacity||' cores ('||round(w.claimed::numeric,1)||' claimed)','none'), '; ' ORDER BY hosts.host), 'no task-hours or live workers in 7d') FROM hosts LEFT JOIN t USING(host) LEFT JOIN j USING(host) LEFT JOIN w USING(host)"
The distance is each host's task-hours not yet run as posted jobs. Posted-job hours count
the job's own result seconds matched by project, task, key, claimant and claim window (with
five seconds for finish reporting), not checkout or batch wait. Reused proofs and lapsed
claims add no task time. Fresh queue keys and worker registrations are decoded to their
content keys and real hosts; live fresh workers are labelled fresh. Both kinds share one
capacity and sampled use per host across projects and kinds, never a sum: the maximum live
capacity and claimed sample are printed once. Live zero-job hosts and historical hosts without
a live worker stay visible.
2026-12-27: MacBook jobs 0.000 of 483.640 task-h; Mini jobs 0.002 of 463.454 task-h; no live workers.
Overlap without overdraft owns contention costs; this owns where work runs.
Candidates: a run that offers the tasks it is holding
without a separate command; commits that are not on the remote; a real run of each project's
non-native tasks on Linux; a consumer deleting its own dispatch scripts.

## No runaway processes
Goal: Paul, 2026-11-29: "this crash can never happen again".
Measure: ps -axo ppid=,command= | awk '$1==1 && /src\/cli\.ts|proof run/ {n++} $1==1 && /proof-sandbox-/ {s++} END {printf "orphaned proof runs: %d; orphaned sandbox processes: %d; ", n+0, s+0}'; sh -c 'd=$(bun -e "console.log(require(\"os\").tmpdir())"); c=$(/usr/bin/getconf DARWIN_USER_CACHE_DIR) || exit; [ -n "$c" ] || { echo "empty cache folder" >&2; exit 1; }; n=0; for d in "$d" "$c"; do [ "$d" != "$last" ] || continue; last=$d; for f in "$d"/proof-sandbox-?????? "$d"/proof-declarations-??????; do [ -d "$f" ] || continue; p=$(cat "$f.owner" 2>/dev/null); ps -p "${p:-0}" >/dev/null 2>&1 || n=$((n+1)); done; done; echo "scratch folders without a live owner: $n"'
