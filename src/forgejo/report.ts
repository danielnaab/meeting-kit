/**
 * `meeting-kit report --workflow NAME --run ID --url URL [--alert-command CMD] RESULTS`: the Forgejo workflow's end
 * (forgejo/agents.sh runs it): what the runs it collected in RESULTS add up to, and how the owner hears about it.
 *
 * RESULTS is JSON, `{"kind": "run", "agent": NAME, "run": R}` or `{"kind": "workday", "gate": G, "triage": T,
 * "briefings": [R...]}`, or a list of them (a scheduled tick: the workday, then synthesis). Each R is a runner summary (src/runner/runner.ts RunSummary), the gate's meetings/1
 * listing, null for a step that did not run, or `{"error": {"message", "step_id"}}` for one that failed: the shapes
 * the Windmill flows have, so the rule is the same one, windmill/f/meeting_kit/shared/review.ts.
 *
 * How the owner hears (docs/forgejo.md):
 *   - notices from runs that succeeded: one MeetingAgentNotice per workflow run;
 *   - failures: one MeetingAgentFailed per workflow run, naming each failure, with the run's URL; and exit 1.
 * Both through CMD, called `CMD -s warning -l workflow=NAME -l run=ID ALERTNAME SUMMARY DESCRIPTION`. Without CMD,
 * they go to the job log as ::warning:: and ::error:: lines. A notice CMD can't send is a failure, with the notice
 * in the log.
 *
 * Exit codes: 0 nothing failed; 1 something failed, or an alert couldn't be sent; 2 bad arguments or results.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { failureMessage, isFailure, noticeAlert, runnerNotices, workdayReview, type Review } from "../../windmill/f/meeting_kit/shared/review.ts";

export const FAILED_ALERT = "MeetingAgentFailed";
const USAGE = "usage: meeting-kit report --workflow NAME --run ID --url URL [--alert-command CMD] RESULTS";
const MAX_SUMMARY = 300;
const MAX_DESCRIPTION = 2000;

export interface ReportDeps {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  /** How long the alert command may take (default 60 s): a hung one is stopped and counts as not sent. */
  alertTimeoutMs?: number;
}

/** The review of a results file. Throws on a shape it doesn't know. */
export function review(results: any): Review {
  if (Array.isArray(results)) {
    const parts = results.map(review);
    return { problems: parts.flatMap((p) => p.problems), notices: parts.flatMap((p) => p.notices) };
  }
  if (results?.kind === "run" && typeof results.agent === "string") {
    const run = results.run ?? null;
    return { problems: isFailure(run) ? [`${results.agent} failed: ${failureMessage(run)}`] : [], notices: runnerNotices(run) };
  }
  if (results?.kind === "workday") {
    const { problems, notices } = workdayReview(results.gate ?? null, results.triage ?? null, results.briefings ?? []);
    return { problems, notices };
  }
  throw new Error(`results: kind must be "run" (with agent) or "workday"`);
}

const oneLine = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);

export async function main(argv: string[], deps: ReportDeps): Promise<number> {
  let values: Record<string, string | undefined>;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      options: { workflow: { type: "string" }, run: { type: "string" }, url: { type: "string" }, "alert-command": { type: "string" } },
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
  let r: Review;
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
