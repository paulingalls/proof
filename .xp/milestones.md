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
Goal: Paul, 2026-12-27: "there would be a central registry where jobs would be posted and then workers could claim them based on platform support, then report results back to the main registry. Basically a jobs system. And a worker would need to be setup, so have the code etc for each project the worker supports", so that "I could potentially farm some of the non native tests to a linux vm or similar". It holds for any set of hosts a proof user has.
Measure: psql "$(head -1 ~/.config/proof/store)" -Atc "WITH t AS (SELECT host, round(sum(seconds)/3600)::int h FROM results WHERE seconds IS NOT NULL AND finished_at >= to_char(now() - interval '7 days','YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') GROUP BY host), s AS (SELECT sum(h) total FROM t) SELECT 'task-hours 7d: '||total||' h on '||(SELECT count(*) FROM t)||' hosts; '||(SELECT string_agg(host||' '||round(100.0*h/total)||'%', ', ' ORDER BY h DESC) FROM t) FROM s"
The distance is the share still on the hosts agents work on. The spread across hosts cannot by itself tell an agents' host from spare capacity; once jobs exist, count the hours workers ran instead. About nine tenths of the task time on one of them was not native work (by task name, 2026-12-27), so most of it can leave once another host takes jobs. Overlap without overdraft owns what contention costs on a host; this owns where the work runs.
Candidates: a run that offers the tasks it is holding without a separate command; commits that are not on the remote; a real run of each project's non-native tasks on Linux, replacing the count by name; a consumer deleting its own dispatch scripts.

## No runaway processes
Goal: Paul, 2026-11-29: "this crash can never happen again".
Measure: ps -axo ppid=,command= | awk '$1==1 && /src\/cli\.ts|proof run/ {n++} $1==1 && /proof-sandbox-/ {s++} END {printf "orphaned proof runs: %d; orphaned sandbox processes: %d; ", n+0, s+0}'; sh -c 'd=$(bun -e "console.log(require(\"os\").tmpdir())"); c=$(/usr/bin/getconf DARWIN_USER_CACHE_DIR) || exit; [ -n "$c" ] || { echo "empty cache folder" >&2; exit 1; }; n=0; for d in "$d" "$c"; do [ "$d" != "$last" ] || continue; last=$d; for f in "$d"/proof-sandbox-?????? "$d"/proof-declarations-??????; do [ -d "$f" ] || continue; p=$(cat "$f.owner" 2>/dev/null); ps -p "${p:-0}" >/dev/null 2>&1 || n=$((n+1)); done; done; echo "scratch folders without a live owner: $n"'
