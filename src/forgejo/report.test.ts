// `meeting-kit report`: the Forgejo workflow's last word on a run, from the results its helper collected. The review
// is windmill/f/meeting_kit/shared/review.ts's; the alert goes through the configured command, here a stand-in that
// records its arguments.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

async function report(results: unknown, alert?: string) {
  const file = join(dir, "results.json");
  writeFileSync(file, JSON.stringify(results));
  const out: string[] = [];
  const args = ["--workflow", "meeting-agents", "--run", "42", "--url", "https://git.example.com/a/b/actions/runs/42", ...(alert ? ["--alert-command", alert] : []), file];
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
