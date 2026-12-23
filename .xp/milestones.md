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
Goal: Paul (via legacy-mini, #74): "a usable solution that works for multiple projects and doesn't overdraft CPU"; "careful with lanes that we don't blow CPU". The run overlaps tasks up to what the host can give.
Measure: sqlite3 -readonly ~/.local/state/proof/proof.db "WITH d AS (SELECT max(substr(finished_at,1,10)) day FROM results WHERE project='legacy' AND substr(finished_at,12,5) BETWEEN '10:00' AND '10:10'), r AS (SELECT seconds, finished_at FROM results, d WHERE project='legacy' AND finished_at BETWEEN day||'T10:00' AND day||'T16:00') SELECT 'legacy super '||(SELECT day FROM d)||': '||count(*)||' results, wall '||round((julianday(max(finished_at))-julianday(min(finished_at)))*1440)||' min, mean concurrency '||round(sum(seconds)/86400.0/(julianday(max(finished_at))-julianday(min(finished_at))),2) FROM r"
Candidates: host-CPU admission gate (#74 card c: os.cpus() idle sampling, one admission per sample above C/2); per-task rusage weights only if the gate still lets heavy tasks stack (#74 d)

## No runaway processes
Goal: Paul, 2026-11-29: "this crash can never happen again".
Measure: ps -axo ppid=,command= | awk '$1==1 && /src\/cli\.ts|proof run/ {n++} $1==1 && /proof-sandbox-/ {s++} END {printf "orphaned proof runs: %d; orphaned sandbox processes: %d; ", n+0, s+0}'; sh -c 'd=$(bun -e "console.log(require(\"os\").tmpdir())"); n=0; for f in "$d"/proof-sandbox-?????? "$d"/proof-declarations-??????; do [ -d "$f" ] || continue; p=$(cat "$f.owner" 2>/dev/null); ps -p "${p:-0}" >/dev/null 2>&1 || n=$((n+1)); done; echo "scratch folders without a live owner: $n"'
