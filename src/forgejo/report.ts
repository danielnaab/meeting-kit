/**
 * `meeting-kit report --workflow NAME --run ID --url URL [--alert-command CMD] [--preexisting-state FILE] RESULTS`:
 * the Forgejo workflow's end
 * (forgejo/agents.sh runs it): what the runs it collected in RESULTS add up to, and how the owner hears about it.
 *
 * RESULTS is JSON, `{"kind": "run", "agent": NAME, "run": R}` or `{"kind": "workday", "gate": G, "triage": T,
 * "briefings": [R...]}`, or a list of them (a scheduled tick: the workday, then synthesis). Each R is a runner summary (src/runner/runner.ts RunSummary), the gate's meetings/1
 * listing, null for a step that did not run, or `{"error": {"message", "step_id"}}` for one that failed: the shapes
 * the Windmill flows have, so the rule is the same one, windmill/f/meeting_kit/shared/review.ts.
 *
 * How the owner hears (docs/forgejo.md):
 *   - notices from runs that succeeded: one MeetingAgentNotice per workflow run;
 *   - failures: one MeetingAgentFailed per workflow run, naming each failure, with the run's URL; and exit 1;
 *   - pre-existing findings (each summary's `preexisting`, by check: findings already on the branch, which don't fail
 *     a run): a notice for a check whose count is higher than the one FILE kept, in the same MeetingAgentNotice. A
 *     lower count (0 included) only updates FILE. The count for a check is the last run's that reported it. FILE
 *     (JSON, `{"check-kb": 2}`) is written after the alert is sent or tried, whole (a temporary file renamed over
 *     it); a check no run reported keeps its count. Without FILE (a dry run) the counts are logged, never alerted:
 *     the runs come every few minutes, and a lingering finding must not alert each one.
 * Both through CMD, called `CMD -s warning -l workflow=NAME -l run=ID ALERTNAME SUMMARY DESCRIPTION`. Without CMD,
 * they go to the job log as ::warning:: and ::error:: lines. A notice CMD can't send is a failure, with the notice
 * in the log.
 *
 * Exit codes: 0 nothing failed; 1 something failed, or an alert couldn't be sent; 2 bad arguments or results.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { failureMessage, isFailure, noticeAlert, runnerNotices, workdayReview, type Review } from "../../windmill/f/meeting_kit/shared/review.ts";

export const FAILED_ALERT = "MeetingAgentFailed";
const USAGE = "usage: meeting-kit report --workflow NAME --run ID --url URL [--alert-command CMD] [--preexisting-state FILE] RESULTS";
const MAX_SUMMARY = 300;
const MAX_DESCRIPTION = 2000;

export interface ReportDeps {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  /** How long the alert command may take (default 60 s): a hung one is stopped and counts as not sent. */
  alertTimeoutMs?: number;
}

/** Pre-existing findings' counts, by check. */
export type Counts = Record<string, number>;

const isCount = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0;

/** A runner summary's `preexisting`: its counts that are counts. */
function runnerPreexisting(r: unknown): Counts {
  const p = r !== null && typeof r === "object" ? (r as any).preexisting : undefined;
  if (p === null || typeof p !== "object" || Array.isArray(p)) return {};
  return Object.fromEntries(Object.entries(p).filter(([, n]) => isCount(n))) as Counts;
}

/** The review of a results file, with the pre-existing counts its runs reported (the last run's wins). Throws on a shape it doesn't know. */
export function review(results: any): Review & { preexisting: Counts } {
  if (Array.isArray(results)) {
    const parts = results.map(review);
    return { problems: parts.flatMap((p) => p.problems), notices: parts.flatMap((p) => p.notices), preexisting: Object.assign({}, ...parts.map((p) => p.preexisting)) };
  }
  if (results?.kind === "run" && typeof results.agent === "string") {
    const run = results.run ?? null;
    return { problems: isFailure(run) ? [`${results.agent} failed: ${failureMessage(run)}`] : [], notices: runnerNotices(run), preexisting: runnerPreexisting(run) };
  }
  if (results?.kind === "workday") {
    const { problems, notices } = workdayReview(results.gate ?? null, results.triage ?? null, results.briefings ?? []);
    const runs = [results.triage, ...(Array.isArray(results.briefings) ? results.briefings : [])];
    return { problems, notices, preexisting: Object.assign({}, ...runs.map(runnerPreexisting)) };
  }
  throw new Error(`results: kind must be "run" (with agent) or "workday"`);
}

const findings = (n: number) => `${n} pre-existing finding${n === 1 ? "" : "s"}`;

/** The notice for a check whose count rose from `before` (0: first seen). The check and the count, never the findings. */
export function preexistingNotice(check: string, count: number, before: number): string {
  const was = before > 0 ? ` (${before} before)` : "";
  return `${findings(count)} from ${check}${was} ${count === 1 ? "doesn't" : "don't"} block the runs (${check} lists ${count === 1 ? "it" : "them"})`;
}

/** The counts kept at FILE: none when it is absent; a file that can't be read counts as none, with a warning. */
function readCounts(file: string, warn: (line: string) => void): Counts {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    warn(`::warning::cannot read the pre-existing findings' counts at ${file} (${(err as Error).message}); counting from none`);
    return {};
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not a JSON object");
    return Object.fromEntries(Object.entries(parsed).filter(([, n]) => isCount(n))) as Counts;
  } catch (err) {
    warn(`::warning::cannot read the pre-existing findings' counts at ${file} (${(err as Error).message}); counting from none`);
    return {};
  }
}

/** FILE, written whole: a temporary file beside it, renamed over it. A check whose count is 0 is left out. */
function writeCounts(file: string, counts: Counts) {
  mkdirSync(dirname(file), { recursive: true });
  const kept = Object.fromEntries(Object.entries(counts).filter(([, n]) => n > 0).sort(([a], [b]) => a.localeCompare(b)));
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(kept)}\n`);
  renameSync(tmp, file);
}

const oneLine = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);

export async function main(argv: string[], deps: ReportDeps): Promise<number> {
  let values: Record<string, string | undefined>;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: {
        workflow: { type: "string" },
        run: { type: "string" },
        url: { type: "string" },
        "alert-command": { type: "string" },
        "preexisting-state": { type: "string" },
      },
      allowPositionals: true,
      strict: true,
    }) as any);
  } catch (err) {
    deps.stderr(`${(err as Error).message}\n${USAGE}`);
    return 2;
  }
  const { workflow, run, url } = values;
  if (!workflow || !run || !url || positionals.length !== 1) {
    deps.stderr(USAGE);
    return 2;
  }
  let r: Review & { preexisting: Counts };
  try {
    r = review(JSON.parse(readFileSync(positionals[0]!, "utf8")));
  } catch (err) {
    deps.stderr(`cannot read the results at ${positionals[0]}: ${(err as Error).message}`);
    return 2;
  }

  const command = values["alert-command"];
  const labels = ["-l", `workflow=${workflow}`, "-l", `run=${run}`];
  const send = (name: string, summary: string, description: string) => {
    const timeout = deps.alertTimeoutMs ?? 60_000;
    const p = Bun.spawnSync([command!, "-s", "warning", ...labels, "--", name, summary, description], { stdout: "pipe", stderr: "pipe", timeout, killSignal: "SIGKILL" });
    if (p.exitCode === null || p.signalCode) throw new Error(`${command} timed out after ${timeout / 1000} s and was stopped`);
    if (p.exitCode !== 0) {
      const why = `${p.stderr.toString()}${p.stdout.toString()}`.trim().replace(/\s*\n\s*/g, " / ");
      throw new Error(`${command} exited ${p.exitCode}${why ? `: ${why}` : ""}`);
    }
  };

  // Pre-existing findings: a notice only for a count that rose since the counts FILE kept.
  const stateFile = values["preexisting-state"];
  const kept = stateFile ? readCounts(stateFile, deps.stdout) : {};
  const notices = [...r.notices];
  for (const [check, count] of Object.entries(r.preexisting)) {
    if (count === 0 && !(kept[check]! > 0)) continue;
    if (!stateFile) {
      deps.stdout(`pre-existing findings from ${check}: ${count} (no counts kept: not alerted)`);
      continue;
    }
    const before = kept[check] ?? 0;
    if (count > before) notices.push(preexistingNotice(check, count, before));
    else deps.stdout(`pre-existing findings from ${check}: ${count}${count === before ? "" : ` (${before} before)`}, no alert`);
  }
  r = { ...r, notices };

  const problems = [...r.problems];
  const alert = noticeAlert(r.notices, workflow, run);
  if (alert) {
    for (const n of r.notices) deps.stdout(`notice: ${n}`);
    if (!command) deps.stdout(`::warning::${alert.summary}`);
    else {
      try {
        send(alert.name, alert.summary, alert.description);
        deps.stdout(`sent ${alert.name} through ${command}`);
      } catch (err) {
        const n = r.notices.length;
        problems.push(`could not send ${n} notice${n === 1 ? "" : "s"} (${(err as Error).message}): ${r.notices.join(" | ")}`);
      }
    }
  }
  // After the alert was sent or tried: a notice that couldn't be sent is in the failure alert instead.
  if (stateFile && Object.keys(r.preexisting).length > 0) {
    try {
      writeCounts(stateFile, { ...kept, ...r.preexisting });
    } catch (err) {
      problems.push(`could not keep the pre-existing findings' counts at ${stateFile} (${(err as Error).message})`);
    }
  }
  if (problems.length === 0) return 0;

  for (const p of problems) deps.stderr(`::error::${p}`);
  if (command) {
    const summary = oneLine(problems.length === 1 ? `Meeting agents: ${problems[0]}` : `Meeting agents: ${problems.length} failures in ${workflow}`, MAX_SUMMARY);
    const tail = `\nRun: ${url}`;
    const list = problems.map((p) => `- ${p}`).join("\n");
    const description = `${oneLine(list, MAX_DESCRIPTION - tail.length)}${tail}`;
    try {
      send(FAILED_ALERT, summary, description);
      deps.stderr(`sent ${FAILED_ALERT} through ${command}`);
    } catch (err) {
      deps.stderr(`::error::could not send ${FAILED_ALERT} (${(err as Error).message})`);
    }
  }
  return 1;
}
