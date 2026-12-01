// `meeting-kit report`: the Forgejo workflow's last word on a run, from the results its helper collected. The review
// is windmill/f/meeting_kit/shared/review.ts's; the alert goes through the configured command, here a stand-in that
// records its arguments.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./report.ts";

const BASH = Bun.which("bash")!;
let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "report-test-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function alertCommand(exit = 0): string {
  const path = join(dir, "alert");
  writeFileSync(path, `#!${BASH}\nopts() { while [ $# -gt 0 ]; do case "$1" in -s|-l) shift 2 ;; --) return 0 ;; -*) echo "unknown option $1" >&2; return 2 ;; *) shift ;; esac; done; }; opts "$@" || exit 2; printf '%s\\0' "$@" >> "${dir}/alerts"; printf '\\036' >> "${dir}/alerts"\n${exit ? `echo "alert host down" >&2; exit ${exit}` : ""}\n`);
  chmodSync(path, 0o755);
  return path;
}
const sent = (): string[][] => {
  try {
    return readFileSync(join(dir, "alerts"), "utf8").split("\x1e").filter(Boolean).map((l) => l.split("\0").slice(0, -1));
  } catch {
    return [];
  }
};

async function report(results: unknown, alert?: string, extra: string[] = []) {
  const file = join(dir, "results.json");
  writeFileSync(file, JSON.stringify(results));
  const out: string[] = [];
  const args = ["--workflow", "meeting-agents", "--run", "42", "--url", "https://git.example.com/a/b/actions/runs/42", ...(alert ? ["--alert-command", alert] : []), ...extra, file];
  const code = await main(args, { stdout: (s) => void out.push(s), stderr: (s) => void out.push(s) });
  return { code, log: out.join("\n") };
}

const ok = (agent: string, extra: object = {}) => ({ agent, status: "committed", created: [], cost: 0.1, output: null, ...extra });
const failed = (step: string, message: string) => ({ error: { message, step_id: step } });

describe("a single run", () => {
  test("a clean run: nothing to send, exit 0", async () => {
    const r = await report({ kind: "run", agent: "meeting-synthesis", run: ok("meeting-synthesis") }, alertCommand());
    expect(r.code).toBe(0);
    expect(sent()).toEqual([]);
  });

  test("notices become one MeetingAgentNotice, labelled with the workflow and the run", async () => {
    const r = await report({ kind: "run", agent: "meeting-synthesis", run: ok("meeting-synthesis", { notices: ["a recording is not a work meeting"] }) }, alertCommand());
    expect(r.code).toBe(0);
    expect(sent()).toEqual([
      ["-s", "warning", "-l", "workflow=meeting-agents", "-l", "run=42", "--", "MeetingAgentNotice", "Meeting agents: a recording is not a work meeting", "- a recording is not a work meeting"],
    ]);
  });

  test("a failed run becomes one MeetingAgentFailed with the run's URL, and the report exits 1", async () => {
    const r = await report({ kind: "run", agent: "meeting-synthesis", run: { ...ok("meeting-synthesis"), status: "failed", error: "model timed out" } }, alertCommand());
    expect(r.code).toBe(1);
    const [alert] = sent();
    expect(alert!.slice(0, 9)).toEqual(["-s", "warning", "-l", "workflow=meeting-agents", "-l", "run=42", "--", "MeetingAgentFailed", "Meeting agents: meeting-synthesis failed: model timed out"]);
    expect(alert![9]).toBe("- meeting-synthesis failed: model timed out\nRun: https://git.example.com/a/b/actions/runs/42");
    expect(r.log).toContain("::error::meeting-synthesis failed: model timed out");
  });

  test("without an alert command, notices and failures go to the job log, and a failure still fails", async () => {
    const quiet = await report({ kind: "run", agent: "meeting-synthesis", run: ok("meeting-synthesis", { notices: ["n1"] }) });
    expect(quiet.code).toBe(0);
    expect(quiet.log).toContain("::warning::Meeting agents: n1");
    const loud = await report({ kind: "run", agent: "meeting-triage", run: failed("meeting-triage", "no summary") });
    expect(loud.code).toBe(1);
    expect(loud.log).toContain("::error::meeting-triage failed: no summary");
  });

  test("a notice that can't be sent fails the job, with the notice in the log", async () => {
    const r = await report({ kind: "run", agent: "meeting-synthesis", run: ok("meeting-synthesis", { notices: ["n1", "n2"] }) }, alertCommand(3));
    expect(r.code).toBe(1);
    expect(r.log).toMatch(/could not send 2 notices \(.*alert host down.*\): n1 \| n2/);
  });
});

describe("the workday", () => {
  test("every failure is named once; notices from triage and the briefings go in one alert", async () => {
    const results = {
      kind: "workday",
      gate: { schema: "meetings/1", date: "2026-11-30", meetings: [{ id: "2026-11-30/u1" }] },
      triage: ok("meeting-triage", { notices: ["t1"], output: { meetings: [{ uid: "u1" }, { uid: "u2" }] } }),
      briefings: [ok("meeting-briefing", { notices: ["b1"] }), failed("briefing", "write scope: outside")],
    };
    const r = await report(results, alertCommand());
    expect(r.code).toBe(1);
    const [notice, failure] = sent();
    expect(notice!.slice(7)).toEqual(["MeetingAgentNotice", "Meeting agents: 2 notices from meeting-agents", "- t1\n- b1"]);
    expect(failure!.slice(7, 9)).toEqual(["MeetingAgentFailed", "Meeting agents: 1 of 2 briefing runs failed: write scope: outside"]);
  });

  test("a failed gate is the gate's failure, and the skipped triage adds none", async () => {
    const r = await report({ kind: "workday", gate: failed("calendar_gate", "calendar down"), triage: null, briefings: [] }, alertCommand());
    expect(r.code).toBe(1);
    expect(sent().map((a) => a[8])).toEqual(["Meeting agents: calendar gate failed: calendar down"]);
  });

  test("several failures: one alert that counts them", async () => {
    const r = await report({ kind: "workday", gate: { meetings: [1] }, triage: failed("triage", "t"), briefings: [failed("briefing", "x")] }, alertCommand());
    expect(r.code).toBe(1);
    expect(sent().map((a) => a[8])).toEqual(["Meeting agents: 2 failures in meeting-agents"]);
  });
});

describe("a scheduled tick: the workday, then synthesis, in one list", () => {
  test("their notices go in one alert, their failures in another", async () => {
    const r = await report(
      [
        { kind: "workday", gate: { meetings: [] }, triage: null, briefings: [] },
        { kind: "run", agent: "meeting-synthesis", run: { ...ok("meeting-synthesis", { notices: ["s1"] }) } },
        { kind: "run", agent: "meeting-triage", run: failed("meeting-triage", "x") },
      ],
      alertCommand(),
    );
    expect(r.code).toBe(1);
    expect(sent().map((a) => a.slice(7, 9))).toEqual([
      ["MeetingAgentNotice", "Meeting agents: s1"],
      ["MeetingAgentFailed", "Meeting agents: meeting-triage failed: x"],
    ]);
  });
});

describe("pre-existing findings: alerted when a check's count goes up, from the counts the last report kept", () => {
  const counts = (preexisting: Record<string, number>, extra: object = {}) => ({ kind: "run", agent: "meeting-synthesis", run: ok("meeting-synthesis", { preexisting, ...extra }) });
  const stateFile = () => join(dir, "state", "nested", "preexisting-findings");
  const stored = () => (existsSync(stateFile()) ? JSON.parse(readFileSync(stateFile(), "utf8")) : null);
  const withState = (results: unknown, alert?: string) => report(results, alert, ["--preexisting-state", stateFile()]);

  test("first seen: one notice with the check and the count, and the counts are kept", async () => {
    const r = await withState(counts({ "check-kb": 2, "check-tasks": 0 }), alertCommand());
    expect(r.code).toBe(0);
    expect(sent()).toEqual([
      [
        "-s", "warning", "-l", "workflow=meeting-agents", "-l", "run=42", "--", "MeetingAgentNotice",
        "Meeting agents: 2 pre-existing findings from check-kb don't block the runs (check-kb lists them)",
        "- 2 pre-existing findings from check-kb don't block the runs (check-kb lists them)",
      ],
    ]);
    expect(stored()).toEqual({ "check-kb": 2 });
    // Written whole: no temporary file left beside it.
    expect(readdirSync(join(dir, "state", "nested"))).toEqual(["preexisting-findings"]);
  });

  test("the same count again: no alert; a rise: an alert with the count before", async () => {
    await withState(counts({ "check-kb": 1 }), alertCommand());
    await withState(counts({ "check-kb": 1 }), alertCommand());
    expect(sent()).toHaveLength(1);
    expect(sent()[0]![8]).toBe("Meeting agents: 1 pre-existing finding from check-kb doesn't block the runs (check-kb lists it)");
    await withState(counts({ "check-kb": 3 }), alertCommand());
    expect(sent().map((a) => a[8])).toEqual([
      "Meeting agents: 1 pre-existing finding from check-kb doesn't block the runs (check-kb lists it)",
      "Meeting agents: 3 pre-existing findings from check-kb (1 before) don't block the runs (check-kb lists them)",
    ]);
    expect(stored()).toEqual({ "check-kb": 3 });
  });

  test("a fall or a clear: no alert, and the kept count follows it, so a rise from there alerts", async () => {
    await withState(counts({ "check-kb": 3 }), alertCommand());
    const fell = await withState(counts({ "check-kb": 1 }), alertCommand());
    expect(fell.log).toContain("pre-existing findings from check-kb: 1 (3 before), no alert");
    expect(stored()).toEqual({ "check-kb": 1 });
    await withState(counts({ "check-kb": 0 }), alertCommand());
    expect(stored()).toEqual({});
    expect(sent()).toHaveLength(1);
    await withState(counts({ "check-kb": 1 }), alertCommand());
    expect(sent().map((a) => a[8])).toHaveLength(2);
  });

  test("a check no run reported (a failed run): its kept count stays", async () => {
    await withState(counts({ "check-kb": 2, "check-tasks": 1 }), alertCommand());
    const r = await withState({ kind: "run", agent: "meeting-synthesis", run: failed("meeting-synthesis", "x") }, alertCommand());
    expect(r.code).toBe(1);
    expect(stored()).toEqual({ "check-kb": 2, "check-tasks": 1 });
  });

  test("the workday: the last run's count for each check, in the one notice alert with the runs' notices", async () => {
    const results = {
      kind: "workday",
      gate: { schema: "meetings/1", date: "2026-11-30", meetings: [{ id: "2026-11-30/u1" }] },
      triage: ok("meeting-triage", { notices: ["t1"], preexisting: { "check-kb": 1 } }),
      briefings: [ok("meeting-briefing", { preexisting: { "check-kb": 2 } }), failed("briefing", "x")],
    };
    const r = await withState(results, alertCommand());
    expect(r.code).toBe(1);
    const [notice] = sent();
    expect(notice!.slice(7)).toEqual([
      "MeetingAgentNotice",
      "Meeting agents: 2 notices from meeting-agents",
      "- t1\n- 2 pre-existing findings from check-kb don't block the runs (check-kb lists them)",
    ]);
    expect(stored()).toEqual({ "check-kb": 2 });
  });

  test("a notice that can't be sent fails the job, and the counts are kept anyway (the failure alert carries it)", async () => {
    const r = await withState(counts({ "check-kb": 2 }), alertCommand(3));
    expect(r.code).toBe(1);
    expect(r.log).toMatch(/could not send 1 notice .*2 pre-existing findings from check-kb/);
    expect(stored()).toEqual({ "check-kb": 2 });
  });

  test("a kept file that can't be read counts as none, with a warning, and is written over", async () => {
    await withState(counts({ "check-kb": 1 }));
    writeFileSync(stateFile(), "not json");
    const r = await withState(counts({ "check-kb": 1 }), alertCommand());
    expect(r.code).toBe(0);
    expect(r.log).toContain(`::warning::cannot read the pre-existing findings' counts at ${stateFile()}`);
    expect(sent()).toHaveLength(1);
    expect(stored()).toEqual({ "check-kb": 1 });
  });

  test("without --preexisting-state (a dry run, Windmill's shapes): counts are logged, never alerted", async () => {
    const r = await report(counts({ "check-kb": 2 }), alertCommand());
    expect(r.code).toBe(0);
    expect(sent()).toEqual([]);
    expect(r.log).toContain("pre-existing findings from check-kb: 2 (no counts kept: not alerted)");
    expect(existsSync(join(dir, "state"))).toBe(false);
  });

  test("counts that aren't non-negative integers are not counts", async () => {
    const r = await withState(counts({ "check-kb": -1, x: "2" as any, y: 1.5 }), alertCommand());
    expect(r.code).toBe(0);
    expect(sent()).toEqual([]);
  });
});

test("an alert command that hangs is stopped, and counts as not sent", async () => {
  const path = join(dir, "hang");
  writeFileSync(path, `#!${BASH}\nsleep 30\n`);
  chmodSync(path, 0o755);
  const file = join(dir, "results.json");
  writeFileSync(file, JSON.stringify({ kind: "run", agent: "meeting-synthesis", run: ok("meeting-synthesis", { notices: ["n1"] }) }));
  const out: string[] = [];
  const code = await main(["--workflow", "w", "--run", "1", "--url", "u", "--alert-command", path, file], { stdout: (s) => void out.push(s), stderr: (s) => void out.push(s), alertTimeoutMs: 200 });
  expect(code).toBe(1);
  expect(out.join("\n")).toMatch(/could not send 1 notice \(.*timed out.*\): n1/);
});

test("bad arguments or results exit 2", async () => {
  expect((await main([], { stdout: () => {}, stderr: () => {} }))).toBe(2);
  const r = await report({ kind: "other" });
  expect(r.code).toBe(2);
});
