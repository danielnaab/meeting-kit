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
# What runs (from the event): a schedule or a push runs meeting-synthesis, the other schedule workday-start; a manual
# dispatch runs the agent it names. workday-start is the calendar gate (`pot dispatch --recipe meetings`), triage
# given the gate's day, then one briefing per meeting triage chose. Every step carries on after a failure. At the end,
# `meeting-kit report` reviews what the runs returned, alerts the owner (notices, failures), and fails the job once,
# naming every failure.
#
# Its environment is the workflow's: EVENT, SCHEDULE, REF, INPUT_AGENT, INPUT_MEETING, INPUT_DRY_RUN, DEPLOY_KEY,
# KNOWN_HOSTS, TZ, RUNNER_TEMP, and MK_* (rendered from meeting-kit.yaml). MK_NOW (epoch seconds) is for the kit's
# tests only.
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

# in_list VALUE LIST: LIST is `*` or comma-separated.
in_list() { [ "$2" = "*" ] || case ",$2," in *",$1,"*) true ;; *) false ;; esac; }

# due CRON SPEC: whether the schedule slot that fired is SPEC's ("HOURS DAYS" in TZ). The slot is CRON's latest
# (hour, minute) at or before now, in UTC: a job that waited in the queue still checks the time it was meant for.
due() {
  local mins hours lh ld now slot=0 d day h m t
  read -r mins hours _ <<<"$1"
  read -r lh ld <<<"$2"
  [ "$hours" != "*" ] || hours="$(seq -s, 0 23)"
  now="${MK_NOW:-$(date -u +%s)}"
  for d in 1 0; do
    day="$(date -u -d "@$((now - d * 86400))" +%F)"
    for h in ${hours//,/ }; do
      for m in ${mins//,/ }; do
        t="$(date -u -d "$day $(printf '%02d:%02d' "$h" "$m")" +%s)"
        if [ "$t" -le "$now" ] && [ "$t" -gt "$slot" ]; then slot="$t"; fi
      done
    done
  done
  in_list "$(date -d "@$slot" +%-H)" "$lh" && in_list "$(date -d "@$slot" +%w)" "$ld"
}

case "$EVENT" in
  workflow_dispatch) job="$INPUT_AGENT" dry="$INPUT_DRY_RUN" ;;
  push) job=meeting-synthesis dry=false ;;
  schedule)
    dry=false
    if [ "$SCHEDULE" = "$MK_SYNTHESIS_CRON" ]; then job=meeting-synthesis spec="$MK_SYNTHESIS_LOCAL"
    elif [ "$SCHEDULE" = "$MK_WORKDAY_CRON" ]; then job=workday-start spec="$MK_WORKDAY_LOCAL"
    else echo "::error::the schedule '$SCHEDULE' is none of this workflow's; render it again" >&2; exit 1
    fi
    if [ -n "$spec" ] && ! due "$SCHEDULE" "$spec"; then
      echo "$job: not its hour in $TZ (hours and weekdays: $spec); nothing to do"
      exit 0
    fi
    ;;
  *) echo "::error::this workflow runs on a schedule, a push or a dispatch, not on $EVENT" >&2; exit 1 ;;
esac
case "$job" in meeting-synthesis | meeting-triage | meeting-briefing | workday-start) ;;
  *) echo "::error::no such agent: $job" >&2; exit 1 ;; esac
case "$dry" in true | false) ;; *) echo "::error::dry_run is true or false, not '$dry'" >&2; exit 1 ;; esac
if [ "$job" = meeting-briefing ] && [ -z "${INPUT_MEETING:-}" ]; then
  echo "::error::meeting-briefing needs a meeting (<date>/<uid>, from meeting-kit meetings)" >&2; exit 1
fi
# A real run lands on main: from any other ref, main would fast-forward to that ref.
if [ "$dry" != true ] && [ "$REF" != refs/heads/main ]; then
  echo "::error::a real run only from main (this is $REF); dispatch with dry_run on, or from main" >&2; exit 1
fi
echo "$job (dry run: $dry)"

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

# land ID AGENT: the run's commits on main, pushed (not in a dry run). Sets why on failure.
land() {
  local id="$1" agent="$2" commits before
  commits="$(pot runs "$id" --json | jq -r '(.clone.commits // 0) + (.clone.scionCommits // 0)')" ||
    { why="pot runs $id failed"; return 1; }
  if [ "$commits" = 0 ]; then
    pot review "$id" --discard >&2 || echo "::warning::pot review $id --discard failed; the clone is pruned later" >&2
    return 0
  fi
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
  pot review "$id" --discard >&2 || echo "::warning::pot review $id --discard failed; the clone is pruned later" >&2
}

# agent AGENT STEP LIMIT [LABEL]: one agent run, landed. Sets result: its summary, or a failure (LABEL first).
agent() {
  local label="${4:-}" status
  dispatch "$1" "$3"
  if [ -z "$run_id" ]; then failed "$2" "${label}pot dispatch started no run (exit $rc)"; return; fi
  if ! jq -e 'type == "object" and has("status")' <<<"$out" >/dev/null 2>&1; then
    failed "$2" "${label}$1 printed no summary (exit $rc; pot run $run_id)"; return
  fi
  status="$(jq -r .status <<<"$out")"
  if [ "$rc" -ne 0 ] || [ "$status" = failed ]; then
    failed "$2" "${label}$(jq -r --arg rc "$rc" '.error // "exit \($rc)"' <<<"$out") (pot run $run_id)"; return
  fi
  if ! land "$run_id" "$1"; then failed "$2" "${label}$why"; return; fi
  echo "$1: $status" >&2
  result="$out"
}

limit() { case "$1" in meeting-synthesis) echo 90m ;; meeting-triage) echo 15m ;; *) echo 25m ;; esac; }

# --- the job --------------------------------------------------------------------------------------------------------
results="$work/results.json"
if [ "$job" = workday-start ]; then
  # The calendar gate: the day's meetings, through the agents' calendar server. No model, no commit.
  gate_ok=false
  dispatch meetings 5m
  if [ -z "$run_id" ]; then failed calendar_gate "pot dispatch started no run (exit $rc)"
  elif [ "$rc" -ne 0 ] || ! jq -e '.schema == "meetings/1"' <<<"$out" >/dev/null 2>&1; then
    failed calendar_gate "the gate listed no meetings/1 day (exit $rc; pot run $run_id)"
  else
    result="$out" gate_ok=true
    pot review "$run_id" --discard >&2 || echo "::warning::pot review $run_id --discard failed" >&2
  fi
  gate="$result"
  triage=null
  : >"$work/briefings.jsonl"
  if [ "$gate_ok" = true ] && [ "$(jq '.meetings | length' <<<"$gate")" -gt 0 ]; then
    inputs "" "" "$gate"
    agent meeting-triage triage "$(limit meeting-triage)"
    triage="$result"
    inputs "" "" ""
    date="$(jq -r .date <<<"$gate")"
    # One briefing per meeting triage chose, in its order, each landed before the next starts.
    while IFS=$'\t' read -r -u 3 uid why_line; do
      [ -n "$uid" ] || continue
      [ -n "${why_line// /}" ] || why_line=""
      inputs "$date/$uid" "$why_line" ""
      agent meeting-briefing briefing "$(limit meeting-briefing)" "$date/$uid: "
      printf '%s\n' "$result" >>"$work/briefings.jsonl"
    done 3< <(jq -r '(.output.meetings // [])[] | [.uid // "", ((.why // "") | gsub("[\\r\\n\\t]+"; " "))] | @tsv' <<<"$triage" 2>/dev/null)
    inputs "" "" ""
  elif [ "$gate_ok" = true ]; then
    echo "no meetings to prepare for today: no triage" >&2
  fi
  jq -n --argjson gate "$gate" --argjson triage "$triage" --slurpfile briefings "$work/briefings.jsonl" \
    '{kind: "workday", gate: $gate, triage: $triage, briefings: $briefings}' >"$results"
else
  [ "$job" != meeting-briefing ] || inputs "$INPUT_MEETING" "" ""
  agent "$job" "$job" "$(limit "$job")"
  jq -n --arg agent "$job" --argjson run "$result" '{kind: "run", agent: $agent, run: $run}' >"$results"
fi

# --- the end: review, alert, and the job's status --------------------------------------------------------------------
args=(report --workflow "$MK_WORKFLOW" --run "$MK_RUN" --url "$MK_RUN_URL")
[ -z "$MK_ALERT_COMMAND" ] || args+=(--alert-command "$MK_ALERT_COMMAND")
status=0
"$tools/bin/meeting-kit" "${args[@]}" "$results" || status=$?
# 0 or 1: the report has told the owner, and the workflow's failure step need not.
[ "$status" -gt 1 ] || : >"$RUNNER_TEMP/meeting-kit-reported"
exit "$status"
