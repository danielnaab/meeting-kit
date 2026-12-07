# agents.sh: the meeting agents' Forgejo job, after the checkout. `meeting-kit render` copies it from the kit to
# .forgejo/meeting-kit/agents.sh; the workflow beside it runs it with bash. Edit the kit's copy, not the rendered one.
#
# Every agent runs under pot, in a `pot dispatch --recipe` clone of this checkout's main, with the kit's recipes
# (pattern.nix): it commits there and never pushes. This script, on the host, lands each run before the next starts,
# since the next one clones main as it is then:
#
#   pot dispatch --recipe AGENT     the run; pot prints `pot: run ID · ...` on stderr, the runner's summary on stdout
#   pot runs ID --json              how many commits it made; none: pot review ID --discard
#   pot review ID --fetch           its commits, as pot-ID/main
#   meeting-write-scope             the commits against the agent's write scope (meeting-kit write-scope)
#   git merge --ff-only, git push   main, with the deploy key (not in a dry run); then pot review ID --discard
#
# What runs (from the event): a push runs meeting-synthesis; a manual dispatch runs the agent it names. The one
# schedule (the synthesis cron) runs workday-start when it is due, and meeting-synthesis otherwise (the next tick). workday-start is due
# on a weekday MK_WORKDAY_DAYS names (cron weekdays, 0 = Sunday), from MK_WORKDAY_START until MK_WORKDAY_UNTIL (HHMM,
# local time in TZ), once per local date: a state file on the runner holds the date it last started, written before
# its first dispatch, so a workday that failed is not retried that day. workday-start is the calendar gate (`pot
# dispatch --recipe meetings`), triage given the gate's day, then one briefing per meeting triage chose. Every step
# carries on after a failure. At the end, `meeting-kit report` reviews what the runs returned, alerts the owner
# (notices, failures), and fails the job once, naming every failure. Findings already on the branch (each run's
# `preexisting` counts) are alerted only when a check's count rises: the report keeps the counts it last saw in a
# second state file, which a dry run neither reads nor writes.
#
# Its environment is the workflow's: EVENT, REF, INPUT_AGENT, INPUT_MEETING, INPUT_DRY_RUN, DEPLOY_KEY, KNOWN_HOSTS,
# TZ, RUNNER_TEMP, HOME (XDG_STATE_HOME), and MK_* (rendered from meeting-kit.yaml, or the run's). MK_NOW (epoch
# seconds) is for the kit's tests only.
set -euo pipefail

work="$(mktemp -d "$RUNNER_TEMP/meeting-kit.XXXXXX")"
cleanup() { case "$work" in "$RUNNER_TEMP"/meeting-kit.*) rm -rf -- "$work" ;; esac; }
trap cleanup EXIT

# --- the secrets: into files, out of the environment, before anything else runs -------------------------------------
(
  umask 077
  printf '%s\n' "${DEPLOY_KEY:-}" >"$work/key"
  printf '%s\n' "${KNOWN_HOSTS:-}" >"$work/known_hosts"
)
unset DEPLOY_KEY KNOWN_HOSTS

# --- what to run ----------------------------------------------------------------------------------------------------

# now ARGS...: date(1) in TZ, at MK_NOW when the tests set it.
now() { if [ -n "${MK_NOW:-}" ]; then date -d "@$MK_NOW" "$@"; else date "$@"; fi; }

case "${MK_REPOSITORY:-}" in */*/* | */ | /* | *..* | '') echo "::error::MK_REPOSITORY is not owner/repo: '${MK_REPOSITORY:-}'" >&2; exit 1 ;; esac
state="${XDG_STATE_HOME:-$HOME/.local/state}/meeting-kit/$MK_REPOSITORY/$MK_WORKFLOW"
started="$state/workday-started"
preexisting="$state/preexisting-findings"
today="$(now +%F)"
echo "workday date file: $started"

# workday_due: a weekday the schedule names, within its hours, and not started yet today.
workday_due() {
  local hm
  hm="$(now +%H%M)"
  case ",$MK_WORKDAY_DAYS," in *",$(now +%w),"*) ;; *) return 1 ;; esac
  [ $((10#$hm)) -ge $((10#$MK_WORKDAY_START)) ] && [ $((10#$hm)) -lt $((10#$MK_WORKDAY_UNTIL)) ] || return 1
  [ "$(cat "$started" 2>/dev/null || true)" != "$today" ]
}

jobs=()
case "$EVENT" in
  workflow_dispatch) jobs=("$INPUT_AGENT") dry="$INPUT_DRY_RUN" ;;
  push) jobs=(meeting-synthesis) dry=false ;;
  schedule)
    dry=false
    # A tick that starts the workday leaves synthesis to the next tick, so the job stays well inside its time limit.
    if workday_due; then jobs=(workday-start); else jobs=(meeting-synthesis); fi
    ;;
  *) echo "::error::this workflow runs on a schedule, a push or a dispatch, not on $EVENT" >&2; exit 1 ;;
esac
case "${jobs[0]}" in meeting-synthesis | meeting-triage | meeting-briefing | workday-start) ;;
  *) echo "::error::no such agent: ${jobs[0]}" >&2; exit 1 ;; esac
case "$dry" in true | false) ;; *) echo "::error::dry_run is true or false, not '$dry'" >&2; exit 1 ;; esac
if [ "${jobs[0]}" = meeting-briefing ] && [ -z "${INPUT_MEETING:-}" ]; then
  echo "::error::meeting-briefing needs a meeting (<date>/<uid>, from meeting-kit meetings)" >&2; exit 1
fi
# A real run lands on main: from any other ref, main would fast-forward to that ref.
# github.ref is refs/heads/main on a dispatch or push, and main alone on a schedule (Forgejo)
if [ "$dry" != true ] && [ "${REF#refs/heads/}" != main ]; then
  echo "::error::a real run only from main (this is $REF); dispatch with dry_run on, or from main" >&2; exit 1
fi
echo "${jobs[*]} (dry run: $dry)"

# --- the host's tools: meeting-kit (report) and meeting-write-scope, from the repository's tools flake ---------------
tools="$(nix build --no-link --print-out-paths "path:$PWD/$MK_TOOLS_FLAKE#tools" | tail -n 1)"

# --- one run --------------------------------------------------------------------------------------------------------

# The recipes' inputs are variables (pattern.nix): set for each dispatch, empty when unused (the runner reads empty
# as unset).
export MEETING_KIT_DRY_RUN="$dry" MEETING_KIT_MCP_CONFIG=/run/pot/mcp.json
inputs() { export MEETING_KIT_MEETING="$1" MEETING_KIT_WHY="$2" MEETING_KIT_INPUT="$3"; }
inputs "" "" ""

# dispatch RECIPE LIMIT: one pot dispatch, stopped after LIMIT. Sets run_id (empty: pot started none), rc, and out (its
# stdout's last line: the runner's summary, or the gate's listing); stdout's other lines go to the log.
n=0
dispatch() {
  n=$((n + 1))
  local base="$work/$n-$1"
  set +e
  timeout --kill-after=60s "$2" pot dispatch --recipe "$1" </dev/null 2>&1 >"$base.out" | tee "$base.err" >&2
  rc="${PIPESTATUS[0]}"
  set -e
  sed '$d' "$base.out" >&2
  out="$(tail -n 1 "$base.out")"
  run_id="$(sed -n 's/.*pot: run \([0-9a-f]*\) · .*/\1/p' "$base.err" | tail -n 1)"
  if [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; then echo "::error::$1 hit its $2 limit and was stopped" >&2; fi
}

# failed STEP MESSAGE: the step's result, as `meeting-kit report` reads a failure.
failed() {
  echo "$1 failed: $2" >&2
  result="$(jq -nc --arg step "$1" --arg message "$2" '{error: {message: $message, step_id: $step}}')"
}

# commits_of ID: how many commits a pot run made, its submodules' included (runs/2's submoduleCommits, runs/1's
# scionCommits).
commits_of() {
  pot runs "$1" --json | jq -r '(.clone.commits // 0) + (.clone.submoduleCommits // .clone.scionCommits // 0)'
}

# land ID AGENT: the run's commits on main, pushed (not in a dry run). Sets why on failure.
land() {
  local id="$1" agent="$2" commits before
  commits="$(commits_of "$id")" ||
    { why="pot runs $id failed"; return 1; }
  if [ "$commits" = 0 ]; then discard "$id"; return 0; fi
  pot review "$id" --fetch >&2 || { why="pot review $id --fetch failed"; return 1; }
  git log --oneline "main..pot-$id/main" >&2
  "$tools/bin/meeting-write-scope" --agent "$agent" "main..pot-$id/main" >&2 ||
    { why="its commits are outside its write scope; pot run $id is kept for review"; return 1; }
  if [ "$dry" = true ]; then
    echo "dry run: nothing pushed; pot run $id is kept for review" >&2
    return 0
  fi
  before="$(git rev-parse main)"
  git merge -q --ff-only "pot-$id/main" >&2 || { why="main can't fast-forward to pot-$id/main"; return 1; }
  if ! GIT_SSH_COMMAND="ssh -i $work/key -o IdentitiesOnly=yes -o UserKnownHostsFile=$work/known_hosts" \
    git push -q "$MK_PUSH_REMOTE" main >&2; then
    # The next run clones main: not with commits that never landed.
    git reset -q --hard "$before"
    why="the push to main failed; pot run $id is kept for review"
    return 1
  fi
  discard "$id"
}

# discard ID: drop a pot run's clone; a failed discard only warns (pot prunes clones later).
discard() { pot review "$1" --discard >&2 || echo "::warning::pot review $1 --discard failed; the clone is pruned later" >&2; }

# discard_empty ID: drop a failed run's clone when it made no commits (one with commits is kept for review).
discard_empty() {
  local commits
  commits="$(commits_of "$1")" || return 0
  if [ "$commits" = 0 ]; then discard "$1"; else echo "pot run $1 made $commits commit(s); kept for review" >&2; fi
}

# agent AGENT STEP LIMIT [LABEL]: one agent run, landed. Sets result: its summary, or a failure (LABEL first).
agent() {
  local label="${4:-}" status
  dispatch "$1" "$3"
  if [ -z "$run_id" ]; then failed "$2" "${label}pot dispatch started no run (exit $rc)"; return; fi
  if ! jq -e 'type == "object" and has("status")' <<<"$out" >/dev/null 2>&1; then
    failed "$2" "${label}$1 printed no summary (exit $rc; pot run $run_id)"; discard_empty "$run_id"; return
  fi
  status="$(jq -r .status <<<"$out")"
  if [ "$rc" -ne 0 ] || [ "$status" = failed ]; then
    failed "$2" "${label}$(jq -r --arg rc "$rc" '.error // "exit \($rc)"' <<<"$out") (pot run $run_id)"
    discard_empty "$run_id"; return
  fi
  if ! land "$run_id" "$1"; then failed "$2" "${label}$why"; return; fi
  echo "$1: $status" >&2
  result="$out"
}

limit() { case "$1" in meeting-synthesis) echo 90m ;; meeting-triage) echo 15m ;; *) echo 25m ;; esac; }

# --- the jobs -------------------------------------------------------------------------------------------------------

# Briefings start only while the job has used less than this (seconds; the job's limit is 240 minutes, and one
# briefing may take 25). MK_BRIEFING_BUDGET is for the kit's tests only.
budget="${MK_BRIEFING_BUDGET:-12000}"

# A variable reaches pot's run through exec's environment, which has a size limit: triage's input stays well under it.
MAX_INPUT=102400

workday() {
  # Started today: written before the first dispatch, so a workday that fails is not retried until tomorrow. A dry
  # run neither reads nor writes it.
  if [ "$dry" = false ]; then
    mkdir -p -- "$state"
    printf '%s\n' "$today" >"$started"
  fi
  # The calendar gate: the day's meetings, through the agents' calendar server. No model, no commit.
  local gate_ok=false gate triage=null date bytes
  dispatch meetings 5m
  if [ -z "$run_id" ]; then failed calendar_gate "pot dispatch started no run (exit $rc)"
  elif [ "$rc" -ne 0 ] || ! jq -e '.schema == "meetings/1"' <<<"$out" >/dev/null 2>&1; then
    failed calendar_gate "the gate listed no meetings/1 day (exit $rc; pot run $run_id)"
  else
    result="$out" gate_ok=true
  fi
  # The gate never commits: its clone goes once its output is read.
  [ -z "$run_id" ] || discard "$run_id"
  gate="$result"
  : >"$work/briefings.jsonl"
  if [ "$gate_ok" = true ] && [ "$(jq '.meetings | length' <<<"$gate")" -gt 0 ]; then
    bytes="$(printf '%s' "$gate" | wc -c)"
    if [ "$bytes" -gt "$MAX_INPUT" ]; then
      failed triage "the gate's day is $bytes bytes, over the $MAX_INPUT a variable carries to pot; triage did not run"
    else
      inputs "" "" "$gate"
      agent meeting-triage triage "$(limit meeting-triage)"
      inputs "" "" ""
    fi
    triage="$result"
    date="$(jq -r .date <<<"$gate")"
    # One briefing per meeting triage chose, in its order, each landed before the next starts.
    while IFS=$'\t' read -r -u 3 uid why_line; do
      [ -n "$uid" ] || continue
      [ -n "${why_line// /}" ] || why_line=""
      if [ "$SECONDS" -ge "$budget" ]; then
        failed briefing "$date/$uid: not started: the job has used $((SECONDS / 60)) of its $((budget / 60)) minutes for briefings"
        printf '%s\n' "$result" >>"$work/briefings.jsonl"
        continue
      fi
      inputs "$date/$uid" "$why_line" ""
      agent meeting-briefing briefing "$(limit meeting-briefing)" "$date/$uid: "
      printf '%s\n' "$result" >>"$work/briefings.jsonl"
    done 3< <(jq -r '(.output.meetings // [])[] | [.uid // "", ((.why // "") | gsub("[\\r\\n\\t]+"; " "))] | @tsv' <<<"$triage" 2>/dev/null)
    inputs "" "" ""
  elif [ "$gate_ok" = true ]; then
    echo "no meetings to prepare for today: no triage" >&2
  fi
  jq -nc --argjson gate "$gate" --argjson triage "$triage" --slurpfile briefings "$work/briefings.jsonl" \
    '{kind: "workday", gate: $gate, triage: $triage, briefings: $briefings}' >>"$work/parts.jsonl"
}

: >"$work/parts.jsonl"
for job in "${jobs[@]}"; do
  if [ "$job" = workday-start ]; then
    workday
  else
    [ "$job" != meeting-briefing ] || inputs "$INPUT_MEETING" "" ""
    agent "$job" "$job" "$(limit "$job")"
    inputs "" "" ""
    jq -nc --arg agent "$job" --argjson run "$result" '{kind: "run", agent: $agent, run: $run}' >>"$work/parts.jsonl"
  fi
done
results="$work/results.json"
jq -s . "$work/parts.jsonl" >"$results"

# --- the end: review, alert, and the job's status --------------------------------------------------------------------
args=(report --workflow "$MK_WORKFLOW" --run "$MK_RUN" --url "$MK_RUN_URL")
[ -z "$MK_ALERT_COMMAND" ] || args+=(--alert-command "$MK_ALERT_COMMAND")
# The counts of findings already on the branch that the last report saw: a notice only when one rises. Runs of this
# workflow never overlap (its concurrency group), and the report replaces the file whole.
if [ "$dry" = false ]; then
  echo "pre-existing findings' counts: $preexisting"
  args+=(--preexisting-state "$preexisting")
fi
status=0
"$tools/bin/meeting-kit" "${args[@]}" "$results" || status=$?
# 0 or 1: the report has told the owner, and the workflow's failure step need not.
[ "$status" -gt 1 ] || : >"$RUNNER_TEMP/meeting-kit-reported"
exit "$status"
