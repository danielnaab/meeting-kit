// .forgejo/meeting-kit/agents.sh, the Forgejo job's helper, as rendered from examples/meeting-kit.yaml, run with the
// rendered workflow's environment against stand-ins: `pot` plays a scenario and records each dispatch (its inputs and
// the main it would clone), `git` keeps main in a file and records pushes, `nix` names a tools directory whose
// meeting-write-scope records its check, and whose meeting-kit is the kit's own (for `report`). The alert command
// records its arguments. No network, no real secrets.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../config/config.ts";
import { renderForgejo } from "./render.ts";

const BASH = Bun.which("bash")!;
const KIT = join(import.meta.dir, "../..");
const files = renderForgejo(loadConfig(join(KIT, "examples")), "v9.9.9", undefined, 2026);
const workflow = Bun.YAML.parse(files.get(".forgejo/workflows/meeting-agents.yaml")!) as any;
const job = workflow.jobs.agents;
const runStep = job.steps.find((s: any) => s.name === "Run the meeting agents");
/** The rendered environment, without the expressions Forgejo fills in (each test gives those). */
const RENDERED_ENV: Record<string, string> = Object.fromEntries(
  Object.entries({ ...job.env, ...runStep.env }).filter(([, v]) => !String(v).includes("${{")) as [string, string][],
);

/** 2026-11-30 is a Monday; New York is UTC-5 then. 2026-07-06 is a Monday; New York is UTC-4 then. */
const at = (iso: string) => String(Date.parse(iso) / 1000);

let dir: string;
let state: string;
let workspace: string;
let runnerTemp: string;

function stub(path: string, body: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!${BASH}\nset -euo pipefail\nS="${state}"\n${body}\n`);
  chmodSync(path, 0o755);
}

interface Dispatch {
  out?: unknown[];
  rc?: number;
  commits?: number;
  /** The run's record's clone, instead of one with `commits`. */
  clone?: Record<string, number>;
  noRun?: boolean;
}

/** Each recipe's dispatches, in order. A schedule tick ends with synthesis: unless given, it finds nothing to do. */
function scenario(s: Record<string, Dispatch[]>) {
  const nothing = { out: [{ agent: "meeting-synthesis", status: "nothing-to-do", created: [], cost: null, output: null }] };
  writeFileSync(join(state, "scenario.json"), JSON.stringify({ "meeting-synthesis": Array(8).fill(nothing), ...s }));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "agents-sh-test-"));
  state = join(dir, "state");
  workspace = join(dir, "workspace");
  runnerTemp = join(dir, "runner-temp");
  for (const d of [state, workspace, runnerTemp]) mkdirSync(d);
  writeFileSync(join(state, "main"), "base\n");
  mkdirSync(join(workspace, ".forgejo/meeting-kit"), { recursive: true });
  writeFileSync(join(workspace, ".forgejo/meeting-kit/agents.sh"), files.get(".forgejo/meeting-kit/agents.sh")!);
  const stubs = join(dir, "stubs");
  const tools = join(dir, "tools");
  stub(join(stubs, "pot"), `
case "$1" in
  dispatch)
    recipe="$3"
    i="$(cat "$S/count-$recipe" 2>/dev/null || echo 0)"; echo $((i + 1)) > "$S/count-$recipe"
    entry="$(jq -c --arg r "$recipe" --argjson i "$i" '.[$r][$i] // {}' "$S/scenario.json")"
    n=$(( $(cat "$S/ids" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$S/ids"
    id="$(printf 'a%03x' "$n")"
    jq -nc --arg recipe "$recipe" --arg id "$id" --arg main "$(cat "$S/main")" --arg stdin "$(cat)" \\
      '{recipe: $recipe, id: $id, main: $main, stdin: $stdin, env: ($ENV | with_entries(select(.key | test("^MEETING_KIT_|^DEPLOY_KEY$|^KNOWN_HOSTS$"))))}' >> "$S/dispatches.jsonl"
    jq -c '{clone: (.clone // {commits: (.commits // 0), scionCommits: 0})}' <<<"$entry" > "$S/record-$id"
    if [ "$(jq -r '.noRun // false' <<<"$entry")" = true ]; then echo "pot: no recipe $recipe" >&2; exit 2; fi
    echo "pot: run $id · clone of main" >&2
    jq -c '(.out // [])[] | if type == "string" then . else tojson end' <<<"$entry" | jq -r .
    exit "$(jq -r '.rc // 0' <<<"$entry")" ;;
  runs) cat "$S/record-$2" ;;
  review) echo "review $2 $3" >> "$S/log" ;;
esac`);
  stub(join(stubs, "git"), `
case "$1" in
  merge) ref="\${4#pot-}"; echo "\${ref%/main}" > "$S/main"; echo "merge \${ref%/main}" >> "$S/log" ;;
  push)
    key="$(sed 's/.*-i \\([^ ]*\\) .*/\\1/' <<<"$GIT_SSH_COMMAND")"
    m="$(cat "$S/main")"
    echo "push $3 $4 main=$m key=$(cat "$key")" >> "$S/log"
    [ ! -e "$S/fail-push-$m" ] ;;
  rev-parse) cat "$S/main" ;;
  reset) echo "$4" > "$S/main"; echo "reset $4" >> "$S/log" ;;
  log) ;;
  *) echo "git $*" >> "$S/log" ;;
esac`);
  stub(join(stubs, "nix"), `echo "nix $*" >> "$S/log"; echo "${tools}"`);
  stub(join(tools, "bin/meeting-write-scope"), `echo "write-scope $*" >> "$S/log"; id="\${3#main..pot-}"; [ ! -e "$S/scope-fail-\${id%/main}" ]`);
  stub(join(tools, "bin/meeting-kit"), `exec bun "${KIT}/src/cli.ts" "$@"`);
  stub(join(stubs, "send-alert"), `opts() { while [ $# -gt 0 ]; do case "$1" in -s|-l) shift 2 ;; --) return 0 ;; -*) echo "unknown option $1" >&2; return 2 ;; *) shift ;; esac; done; }; opts "$@" || exit 2; printf '%s\\0' "$@" >> "$S/alerts"; printf '\\036' >> "$S/alerts"`);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function run(env: Record<string, string>) {
  const proc = Bun.spawn([BASH, ".forgejo/meeting-kit/agents.sh"], {
    cwd: workspace,
    env: {
      PATH: `${join(dir, "stubs")}:${process.env.PATH}`,
      HOME: dir,
      // date(1) reads TZ's zone here (the flake check sets it to nixpkgs' tzdata).
      ...(process.env.TZDIR ? { TZDIR: process.env.TZDIR } : {}),
      RUNNER_TEMP: runnerTemp,
      ...RENDERED_ENV,
      MK_RUN: "42",
      MK_RUN_URL: "https://git.example.com/alex/example-vault/actions/runs/42",
      REF: "refs/heads/main",
      MK_REPOSITORY: "alex/example-vault",
      // A Monday afternoon in New York: no workday start, unless a test says otherwise.
      MK_NOW: at("2026-11-30T20:00:00Z"),
      INPUT_AGENT: "",
      INPUT_MEETING: "",
      INPUT_DRY_RUN: "",
      DEPLOY_KEY: "FAKE-DEPLOY-KEY",
      KNOWN_HOSTS: "git.example.com ssh-ed25519 FAKE",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, log: `${stdout}\n${stderr}` };
}

const read = (name: string) => (existsSync(join(state, name)) ? readFileSync(join(state, name), "utf8") : "");
const dispatches = (): any[] => read("dispatches.jsonl").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const log = () => read("log").split("\n").filter(Boolean);
const alerts = (): string[][] => read("alerts").split("\x1e").filter(Boolean).map((a) => a.split("\0").slice(0, -1));
const reported = () => existsSync(join(runnerTemp, "meeting-kit-reported"));

const summary = (agent: string, extra: object = {}) => ({ agent, status: "committed", created: [], cost: 0.1, output: null, ...extra });
const synthesisTick = { EVENT: "schedule" };
/** A schedule tick inside the workday's window: 06:07 in New York on Monday 2026-11-30. */
const workdayTick = (now = "2026-11-30T11:07:00Z") => ({ EVENT: "schedule", MK_NOW: at(now) });
const startedFile = () => join(dir, ".local/state/meeting-kit/alex/example-vault/meeting-agents/workday-started");
const started = () => (existsSync(startedFile()) ? readFileSync(startedFile(), "utf8").trim() : null);
const listing = (uids: string[]) => ({ schema: "meetings/1", date: "2026-11-30", calendar: "c", meetings: uids.map((uid) => ({ id: `2026-11-30/${uid}`, uid })), dropped: [] });

describe("one agent", () => {
  test("the synthesis tick: dispatched with its inputs as variables, checked, landed on main, pushed with the key", async () => {
    scenario({ "meeting-synthesis": [{ out: ["a log line", summary("meeting-synthesis")], commits: 1 }] });
    const r = await run(synthesisTick);
    expect(r.code, r.log).toBe(0);
    const [d] = dispatches();
    expect(d.recipe).toBe("meeting-synthesis");
    expect(d.env).toEqual({ MEETING_KIT_DRY_RUN: "false", MEETING_KIT_MCP_CONFIG: "/run/pot/mcp.json", MEETING_KIT_MEETING: "", MEETING_KIT_WHY: "", MEETING_KIT_INPUT: "" });
    expect(log()).toEqual([
      "nix build --no-link --print-out-paths path:" + workspace + "/nix/agent-tools#tools",
      "review a001 --fetch",
      "write-scope --agent meeting-synthesis main..pot-a001/main",
      "merge a001",
      "push ssh://git@git.example.com:2222/alex/example-vault.git main main=a001 key=FAKE-DEPLOY-KEY",
      "review a001 --discard",
    ]);
    expect(r.log).toContain("a log line");
    expect(alerts()).toEqual([]);
    expect(reported()).toBe(true);
  });

  test("a push runs synthesis too; nothing to do: the clone is discarded, nothing pushed", async () => {
    scenario({ "meeting-synthesis": [{ out: [summary("meeting-synthesis", { status: "nothing-to-do" })] }] });
    const r = await run({ EVENT: "push" });
    expect(r.code, r.log).toBe(0);
    expect(log().slice(1)).toEqual(["review a001 --discard"]);
  });

  test("a run's notices reach the owner in one alert", async () => {
    scenario({ "meeting-synthesis": [{ out: [summary("meeting-synthesis", { notices: ["not a work meeting"] })] }] });
    const r = await run(synthesisTick);
    expect(r.code, r.log).toBe(0);
    expect(alerts()).toEqual([
      ["-s", "warning", "-l", "workflow=meeting-agents", "-l", "run=42", "--", "MeetingAgentNotice", "Meeting agents: not a work meeting", "- not a work meeting"],
    ]);
  });

  test("a failed run fails the job once, with one alert naming it", async () => {
    scenario({ "meeting-synthesis": [{ out: [summary("meeting-synthesis", { status: "failed", error: "model timed out" })], rc: 1 }] });
    const r = await run(synthesisTick);
    expect(r.code).toBe(1);
    expect(alerts().map((a) => a.slice(7, 9))).toEqual([["MeetingAgentFailed", "Meeting agents: meeting-synthesis failed: model timed out (pot run a001)"]]);
    expect(log()).not.toContain("merge a001");
    expect(reported()).toBe(true);
  });

  // pot's runs/1 says scionCommits, runs/2 submoduleCommits: a run with only those has commits under either name.
  for (const field of ["scionCommits", "submoduleCommits"]) {
    test(`only submodule commits (${field}): fetched, not discarded as empty`, async () => {
      scenario({ "meeting-synthesis": [{ out: [summary("meeting-synthesis")], clone: { commits: 0, [field]: 1 } }] });
      const r = await run(synthesisTick);
      expect(r.code, r.log).toBe(0);
      expect(log()).toContain("review a001 --fetch");
    });

    test(`a failed run with only submodule commits (${field}) is kept for review`, async () => {
      scenario({ "meeting-synthesis": [{ rc: 1, clone: { commits: 0, [field]: 1 } }] });
      const r = await run(synthesisTick);
      expect(log()).not.toContain("review a001 --discard");
      expect(r.log).toContain("pot run a001 made 1 commit(s); kept for review");
    });
  }

  test("commits outside the write scope are not landed", async () => {
    scenario({ "meeting-synthesis": [{ out: [summary("meeting-synthesis")], commits: 2 }] });
    writeFileSync(join(state, "scope-fail-a001"), "");
    const r = await run(synthesisTick);
    expect(r.code).toBe(1);
    expect(log().some((l) => l.startsWith("merge") || l.startsWith("push"))).toBe(false);
    expect(alerts()[0]![8]).toContain("outside its write scope");
  });

  test("pot starting no run is a failure", async () => {
    scenario({ "meeting-synthesis": [{ noRun: true }] });
    const r = await run(synthesisTick);
    expect(r.code).toBe(1);
    expect(alerts()[0]![8]).toContain("pot dispatch started no run");
  });

  test("without an alert command a failure still fails the job, in the log", async () => {
    scenario({ "meeting-synthesis": [{ out: [summary("meeting-synthesis", { status: "failed", error: "boom" })], rc: 1 }] });
    const r = await run({ ...synthesisTick, MK_ALERT_COMMAND: "" });
    expect(r.code).toBe(1);
    expect(r.log).toContain("::error::meeting-synthesis failed: boom");
    expect(alerts()).toEqual([]);
  });
});

describe("the ref", () => {
  // Forgejo's schedule event names the branch alone (github.ref "main"; the first scheduled tick, 2026-11-30)
  test("a scheduled tick whose ref is the bare branch name runs for real and lands", async () => {
    scenario({ "meeting-synthesis": [{ out: [summary("meeting-synthesis")], commits: 1 }] });
    const r = await run({ ...synthesisTick, REF: "main" });
    expect(r.code, r.log).toBe(0);
    expect(log()).toContain("merge a001");
  });

  test("a real run from a bare branch name other than main is refused", async () => {
    const r = await run({ EVENT: "workflow_dispatch", INPUT_AGENT: "meeting-synthesis", INPUT_DRY_RUN: "false", REF: "topic" });
    expect(r.code).toBe(1);
    expect(r.log).toContain("a real run only from main");
    expect(dispatches()).toEqual([]);
  });
});

describe("a manual run", () => {
  test("a real run only from main", async () => {
    const r = await run({ EVENT: "workflow_dispatch", INPUT_AGENT: "meeting-synthesis", INPUT_DRY_RUN: "false", REF: "refs/heads/topic" });
    expect(r.code).toBe(1);
    expect(r.log).toContain("a real run only from main");
    expect(dispatches()).toEqual([]);
    expect(reported()).toBe(false);
  });

  test("a dry run from a branch: dispatched dry; commits are checked, never landed", async () => {
    scenario({ "meeting-synthesis": [{ out: [summary("meeting-synthesis", { status: "dry-run" })], commits: 1 }] });
    const r = await run({ EVENT: "workflow_dispatch", INPUT_AGENT: "meeting-synthesis", INPUT_DRY_RUN: "true", REF: "refs/heads/topic" });
    expect(r.code, r.log).toBe(0);
    expect(dispatches()[0].env.MEETING_KIT_DRY_RUN).toBe("true");
    expect(log().slice(1)).toEqual(["review a001 --fetch", "write-scope --agent meeting-synthesis main..pot-a001/main"]);
  });

  test("a briefing takes the meeting, and needs one", async () => {
    expect((await run({ EVENT: "workflow_dispatch", INPUT_AGENT: "meeting-briefing", INPUT_DRY_RUN: "true" })).code).toBe(1);
    scenario({ "meeting-briefing": [{ out: [summary("meeting-briefing", { status: "dry-run" })] }] });
    const r = await run({ EVENT: "workflow_dispatch", INPUT_AGENT: "meeting-briefing", INPUT_MEETING: "2026-11-30/u1", INPUT_DRY_RUN: "true" });
    expect(r.code, r.log).toBe(0);
    expect(dispatches()[0].env.MEETING_KIT_MEETING).toBe("2026-11-30/u1");
  });
});

describe("the workday schedule", () => {
  test("each tick starts the workday once a day: a weekday, from 06:00 until noon New York time; else it synthesizes", async () => {
    scenario({ meetings: Array(4).fill({ out: [listing([])] }) });
    const cases: [string, boolean][] = [
      ["2026-11-30T10:52:00Z", false], // 05:52 EST: before the start
      ["2026-11-30T11:07:00Z", true], // 06:07 EST
      ["2026-11-30T11:22:00Z", false], // started today already
      ["2026-07-06T10:07:00Z", true], // 06:07 EDT, the other DST state
      ["2026-12-01T16:22:00Z", true], // 11:22 EST: a runner that was down still starts it before noon
      ["2026-12-02T17:07:00Z", false], // 12:07 EST: too late in the day
      ["2026-11-28T11:07:00Z", false], // Saturday
    ];
    for (const [now, workday] of cases) {
      const before = dispatches().length;
      const r = await run(workdayTick(now));
      expect(r.code, `${now}\n${r.log}`).toBe(0);
      expect(dispatches().slice(before).map((d) => d.recipe), now).toEqual(workday ? ["meetings"] : ["meeting-synthesis"]);
    }
    expect(started()).toBe("2026-12-01");
  });

  test("a workday that fails is not retried that day: the date is written before the gate", async () => {
    scenario({ meetings: [{ out: [], rc: 1 }] });
    expect((await run(workdayTick())).code).toBe(1);
    expect(started()).toBe("2026-11-30");
    expect((await run(workdayTick("2026-11-30T11:22:00Z"))).code).toBe(0);
    expect(dispatches().map((d) => d.recipe)).toEqual(["meetings", "meeting-synthesis"]);
  });

  test("a manual workday: a dry one neither reads nor writes the date; a real one writes it", async () => {
    scenario({ meetings: Array(3).fill({ out: [listing([])] }) });
    const manual = (dry: string) => run({ EVENT: "workflow_dispatch", INPUT_AGENT: "workday-start", INPUT_DRY_RUN: dry, MK_NOW: at("2026-11-30T11:07:00Z") });
    expect((await manual("true")).code).toBe(0);
    expect(started()).toBeNull();
    expect((await manual("false")).code).toBe(0);
    expect(started()).toBe("2026-11-30");
    expect((await manual("true")).code).toBe(0);
    expect(dispatches().map((d) => d.recipe)).toEqual(["meetings", "meetings", "meetings"]);
    // The schedule then leaves the day alone.
    await run(workdayTick("2026-11-30T11:22:00Z"));
    expect(dispatches().at(-1).recipe).toBe("meeting-synthesis");
  });

  test("a day too large to pass to triage is a triage failure, not a failed exec", async () => {
    const big = listing(["u1"]);
    (big.meetings[0] as any).title = "x".repeat(110_000);
    scenario({ meetings: [{ out: [big] }] });
    const r = await run(workdayTick());
    expect(r.code).toBe(1);
    expect(dispatches().map((d) => d.recipe)).toEqual(["meetings"]);
    expect(alerts()[0]![8]).toMatch(/triage failed: the gate's day is \d+ bytes, over the 102400/);
  });

  test("gate, triage with the gate's day, then each briefing landed before the next starts; failures carry on", async () => {
    const gate = listing(["u1", "u2", "u3"]);
    scenario({
      meetings: [{ out: [gate] }],
      "meeting-triage": [{ out: [summary("meeting-triage", { notices: ["t1"], output: { meetings: [{ uid: "u1", why: "w1" }, { uid: "u2", why: "two\nlines" }, { uid: "u3" }] } })] }],
      "meeting-briefing": [
        { out: [summary("meeting-briefing")], commits: 1 },
        { out: [summary("meeting-briefing", { status: "failed", error: "calendar moved" })], rc: 1 },
        { out: [summary("meeting-briefing", { notices: ["b3"] })], commits: 1 },
      ],
    });
    const r = await run(workdayTick());
    expect(r.code).toBe(1);
    const d = dispatches();
    // The tick that runs the workday leaves synthesis to the next tick.
    expect(d.map((x) => x.recipe)).toEqual(["meetings", "meeting-triage", "meeting-briefing", "meeting-briefing", "meeting-briefing"]);
    expect(JSON.parse(d[1].env.MEETING_KIT_INPUT)).toEqual(gate);
    expect(d[1].env.MEETING_KIT_MEETING).toBe("");
    expect(d.slice(2, 5).map((x) => [x.env.MEETING_KIT_MEETING, x.env.MEETING_KIT_WHY, x.env.MEETING_KIT_INPUT])).toEqual([
      ["2026-11-30/u1", "w1", ""],
      ["2026-11-30/u2", "two lines", ""],
      ["2026-11-30/u3", "", ""],
    ]);
    // Each clones main as the run before it left it.
    expect(d.map((x) => x.main)).toEqual(["base", "base", "base", "a003", "a003"]);
    // The gate's clone and the failed briefing's (no commits) are discarded.
    expect(log()).toEqual(expect.arrayContaining(["review a001 --discard", "review a004 --discard"]));
    expect(d.every((x) => x.stdin === "" && x.env.DEPLOY_KEY === undefined)).toBe(true);
    expect(log().filter((l) => l.startsWith("push")).map((l) => l.split(" ")[3])).toEqual(["main=a003", "main=a005"]);
    const [notice, failure] = alerts();
    expect(notice!.slice(7)).toEqual(["MeetingAgentNotice", "Meeting agents: 2 notices from meeting-agents", "- t1\n- b3"]);
    expect(failure!.slice(7, 9)).toEqual(["MeetingAgentFailed", "Meeting agents: 1 of 3 briefing runs failed: 2026-11-30/u2: calendar moved (pot run a004)"]);
    expect(failure![9]).toContain("Run: https://git.example.com/alex/example-vault/actions/runs/42");
  });

  test("past the job's briefing budget, no briefing starts; each one left is a failure the report names", async () => {
    scenario({
      meetings: [{ out: [listing(["u1", "u2"])] }],
      "meeting-triage": [{ out: [summary("meeting-triage", { output: { meetings: [{ uid: "u1" }, { uid: "u2" }] } })] }],
    });
    const r = await run({ ...workdayTick(), MK_BRIEFING_BUDGET: "0" });
    expect(r.code).toBe(1);
    expect(dispatches().map((x) => x.recipe)).toEqual(["meetings", "meeting-triage"]);
    expect(alerts()[0]![8]).toMatch(/2 of 2 briefing runs failed: 2026-11-30\/u1: not started: the job has used \d+ of its \d+ minutes for briefings/);
  });

  test("the job log names the workday's date file, so the runner's home shows", async () => {
    const r = await run(synthesisTick);
    expect(r.log).toContain(`workday date file: ${join(dir, ".local/state/meeting-kit/alex/example-vault/meeting-agents/workday-started")}`);
  });

  test("a push that fails: main goes back, the next briefing clones it, and the failure is named", async () => {
    scenario({
      meetings: [{ out: [listing(["u1", "u2"])] }],
      "meeting-triage": [{ out: [summary("meeting-triage", { output: { meetings: [{ uid: "u1" }, { uid: "u2" }] } })] }],
      "meeting-briefing": [{ out: [summary("meeting-briefing")], commits: 1 }, { out: [summary("meeting-briefing")], commits: 1 }],
    });
    writeFileSync(join(state, "fail-push-a003"), "");
    const r = await run(workdayTick());
    expect(r.code).toBe(1);
    expect(dispatches().map((x) => x.main)).toEqual(["base", "base", "base", "base"]);
    expect(log()).toContain("reset base");
    expect(alerts()[0]![8]).toContain("2026-11-30/u1: the push to main failed");
  });

  test("no meetings: no triage, and nothing to say", async () => {
    scenario({ meetings: [{ out: [listing([])] }] });
    const r = await run(workdayTick());
    expect(r.code, r.log).toBe(0);
    expect(dispatches().map((x) => x.recipe)).toEqual(["meetings"]);
    expect(log()).toContain("review a001 --discard");
    expect(alerts()).toEqual([]);
  });

  test("a failed gate: no triage, and the gate's failure is the one named", async () => {
    scenario({ meetings: [{ out: [], rc: 1 }] });
    const r = await run(workdayTick());
    expect(r.code).toBe(1);
    expect(dispatches().map((x) => x.recipe)).toEqual(["meetings"]);
    expect(log()).toContain("review a001 --discard");
    expect(alerts().map((a) => a[8])).toEqual(["Meeting agents: calendar gate failed: the gate listed no meetings/1 day (exit 1; pot run a001)"]);
  });

  test("a dry workday runs the gate for real and dispatches the rest dry", async () => {
    scenario({ meetings: [{ out: [listing(["u1"])] }], "meeting-triage": [{ out: [summary("meeting-triage", { status: "dry-run" })] }] });
    const r = await run({ EVENT: "workflow_dispatch", INPUT_AGENT: "workday-start", INPUT_DRY_RUN: "true" });
    expect(r.code, r.log).toBe(0);
    expect(dispatches().map((x) => [x.recipe, x.env.MEETING_KIT_DRY_RUN])).toEqual([["meetings", "true"], ["meeting-triage", "true"]]);
    expect(started()).toBeNull();
  });
});

describe("pre-existing findings: alerted when a check's count goes up, not every run", () => {
  const countsFile = (base = join(dir, ".local/state")) => join(base, "meeting-kit/alex/example-vault/meeting-agents/preexisting-findings");
  const kept = (file = countsFile()) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null);
  const withCounts = (preexisting: Record<string, number>) => ({ out: [summary("meeting-synthesis", { preexisting })] });
  const notices = () => alerts().map((a) => a[8]);

  test("first seen alerts; the same count doesn't; a rise does; a fall only updates the kept counts", async () => {
    scenario({ "meeting-synthesis": [{ "check-kb": 2 }, { "check-kb": 2 }, { "check-kb": 3 }, { "check-kb": 1 }, { "check-kb": 0 }].map(withCounts) });
    const first = await run(synthesisTick);
    expect(first.code, first.log).toBe(0);
    expect(first.log).toContain(`pre-existing findings' counts: ${countsFile()}`);
    expect(notices()).toEqual(["Meeting agents: 2 pre-existing findings from check-kb don't block the runs (check-kb lists them)"]);
    expect(kept()).toEqual({ "check-kb": 2 });
    expect((await run(synthesisTick)).code).toBe(0);
    expect(alerts()).toHaveLength(1);
    expect((await run(synthesisTick)).code).toBe(0);
    expect(notices()[1]).toBe("Meeting agents: 3 pre-existing findings from check-kb (2 before) don't block the runs (check-kb lists them)");
    expect(kept()).toEqual({ "check-kb": 3 });
    expect((await run(synthesisTick)).code).toBe(0);
    expect(kept()).toEqual({ "check-kb": 1 });
    expect((await run(synthesisTick)).code).toBe(0);
    expect(kept()).toEqual({});
    expect(alerts()).toHaveLength(2);
  });

  test("the counts live under XDG_STATE_HOME when it is set", async () => {
    scenario({ "meeting-synthesis": [withCounts({ "check-tasks": 1 })] });
    const xdg = join(dir, "xdg");
    expect((await run({ ...synthesisTick, XDG_STATE_HOME: xdg })).code).toBe(0);
    expect(kept(countsFile(xdg))).toEqual({ "check-tasks": 1 });
    expect(kept()).toBeNull();
  });

  test("a dry run neither reads nor writes the kept counts, and alerts none", async () => {
    scenario({ "meeting-synthesis": [withCounts({ "check-kb": 2 }), withCounts({ "check-kb": 4 })] });
    const dry = () => run({ EVENT: "workflow_dispatch", INPUT_AGENT: "meeting-synthesis", INPUT_DRY_RUN: "true" });
    const r = await dry();
    expect(r.code, r.log).toBe(0);
    expect(existsSync(countsFile())).toBe(false);
    mkdirSync(dirname(countsFile()), { recursive: true });
    writeFileSync(countsFile(), '{"check-kb":1}\n');
    expect((await dry()).code).toBe(0);
    expect(readFileSync(countsFile(), "utf8")).toBe('{"check-kb":1}\n');
    expect(alerts()).toEqual([]);
  });

  test("the workday: one notice alert for the runs' notices and the rises", async () => {
    scenario({
      meetings: [{ out: [listing(["u1"])] }],
      "meeting-triage": [{ out: [summary("meeting-triage", { output: { meetings: [{ uid: "u1", why: "w" }] }, preexisting: { "check-kb": 1 } })], commits: 1 }],
      "meeting-briefing": [{ out: [summary("meeting-briefing", { notices: ["b1"], preexisting: { "check-kb": 1 } })], commits: 1 }],
    });
    const r = await run(workdayTick());
    expect(r.code, r.log).toBe(0);
    expect(alerts().map((a) => a.slice(7))).toEqual([
      ["MeetingAgentNotice", "Meeting agents: 2 notices from meeting-agents", "- b1\n- 1 pre-existing finding from check-kb doesn't block the runs (check-kb lists it)"],
    ]);
    expect(kept()).toEqual({ "check-kb": 1 });
  });
});
