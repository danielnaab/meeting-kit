/**
 * One run of one meeting agent: fresh clone, settings, prepare, baseline, model, scope check, finish, index and checks,
 * commit, push.
 *
 * What the run takes from the repository (whether the agent runs here at all, who commits, today, the instructions,
 * the MCP servers and tools, the meeting) comes from the `settings` dependency, read from the first clone
 * (./settings.ts): the runner itself reads no config.
 *
 * Nothing reaches the remote unless every change is inside the agent's write scope and no check finds anything the
 * branch didn't already have. Before the model, the index and the checks run on the clone as it was cloned (the
 * baseline), which is then reset: a finding already on the branch (a broken link committed from an editor) doesn't
 * fail the run, and is counted in the summary (`preexisting`); one the run adds does. A push the remote rejects (another writer got there
 * first) is retried on a fresh clone by replaying the run's deterministic part: the baseline is taken again there,
 * the model's created files are written again and `finish` runs again on top of the new state. No model ever rebases
 * or resolves a conflict; a created file that now exists on the remote fails the run.
 *
 * With --here the run works in the checkout it was started in instead (under pot, a `pot dispatch --recipe` clone):
 * no clone and no push. The checkout must be clean, ignored files included, so the scope check sees only this run's
 * changes and a fallback's reset discards nothing else. The commit stays there, for a host step to check
 * (`meeting-kit write-scope`) and push.
 */
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { AgentDefinition, RunMeeting } from "../agents/types.ts";
import { buildClaudeArgs, type ModelRunner } from "./claude.ts";
import type { RunOptions } from "./cli.ts";
import { clone, commitAll, exec, type Identity, push, status } from "./git.ts";
import { agentNamed, type Agents } from "./registry.ts";
import type { RunSettings, Settings } from "./settings.ts";
import { checkFinishChanges, checkModelChanges } from "./scope.ts";

export type RunStatus = "nothing-to-do" | "pushed" | "committed" | "no-changes" | "failed" | "dry-run";

/** The one-line JSON summary printed at the end; `output` is the structured output of a schema agent. */
export interface RunSummary {
  agent: string;
  status: RunStatus;
  created: string[];
  cost: number | null;
  output: unknown;
  /** From the agent's finish: what the owner should hear about even when the run succeeded. */
  notices?: string[];
  /**
   * Each check that ran after finish (by its program's name): how many findings it had that were already on the branch,
   * 0 included. Counts, never the findings. Not a notice: a lingering finding would alert every run, so whoever keeps
   * state across runs decides when the owner hears about it (`meeting-kit report --preexisting-state`).
   */
  preexisting?: Record<string, number>;
  /** Present when the model ran on the fallback: why ("usage-limit"). */
  fallback?: "usage-limit";
  error?: string;
}

export interface Notifier {
  notify(summary: RunSummary): void | Promise<void>;
}

/** The tools the checks need: notebook-kit's, from the version whose checks take --findings. */
const CHECK_TOOLS = "nb-index, check-kb, check-tasks (notebook-kit v3.2.0 or later)";

/**
 * The indexes and the checks a run calls, in the clone, before the model (the baseline) and after finish. An index
 * writes files and must exit 0. A check prints only its findings, one per line on stdout, the same lines for the same
 * files: exit 0 is clean, 1 is findings, anything else is a check that couldn't run.
 */
export interface Checks {
  indexes: string[][];
  checks: string[][];
}

/** Without a tools directory: the programs from PATH. */
export const DEFAULT_INDEXES: string[][] = [["nb-index"]];
export const DEFAULT_CHECKS: string[][] = [["check-kb", "--findings"], ["check-tasks", "--findings"]];

/** With `toolsDir` (MEETING_KIT_TOOLS): the same programs, run from that directory. */
export function defaultChecks(toolsDir?: string): Checks {
  const from = ([program, ...args]: string[]) => (toolsDir ? [join(toolsDir, program!), ...args] : [program!, ...args]);
  return { indexes: DEFAULT_INDEXES.map(from), checks: DEFAULT_CHECKS.map(from) };
}

/** The checks whose program is not there: a path that isn't an executable file, or a name not on PATH. */
export function missingChecks(checks: string[][]): string[] {
  return checks
    .map((cmd) => cmd[0]!)
    .filter((program) => {
      if (!program.includes("/")) return Bun.which(program) === null;
      try {
        accessSync(program, constants.X_OK);
        return false;
      } catch {
        return true;
      }
    });
}

export const MAX_PUSH_ATTEMPTS = 3;

export interface RunnerDeps {
  agents: Agents;
  /**
   * The kit's own checkout: agent instruction templates and schemas are read here, the same version as the agent
   * code. The repository's appendices are read from the clone.
   */
  codeRoot: string;
  model: ModelRunner;
  /**
   * Run instead when `model` stops on its account's usage limit (claude.ts fallbackFromEnv): once, on the same clone,
   * reset to the commit it was cloned at. Absent: such a run fails like any other.
   */
  fallback?: ModelRunner;
  notifier: Notifier;
  /** Run in the clone, in order, at the baseline and after finish: indexes first (Checks), then checks. */
  indexes?: string[][];
  checks?: string[][];
  log?: (line: string) => void;
  /** Dry-run output (stdout). */
  print?: (text: string) => void;
  /** What the run takes from the repository, read from its first clone (./settings.ts meetingKitSettings). */
  settings: Settings;
}

class RunFailure extends Error {}

/** Everything the replay on a fresh clone needs. */
interface Outcome {
  files: Map<string, Buffer>;
  output: unknown;
}

export async function runAgent(opts: RunOptions, deps: RunnerDeps): Promise<RunSummary> {
  const log = deps.log ?? ((line) => console.error(`[${opts.agent}] ${line}`));
  const print = deps.print ?? ((text) => console.log(text));
  const tools: Checks = { indexes: deps.indexes ?? DEFAULT_INDEXES, checks: deps.checks ?? DEFAULT_CHECKS };
  const summary: RunSummary = { agent: opts.agent, status: "failed", created: [], cost: null, output: null };
  const work = mkdtempSync(join(tmpdir(), `meeting-kit-${opts.agent.replace(/[^\w-]/g, "_")}-`));
  // The MCP config can hold credentials: it lives beside the clone, never inside it, and never outlives the run.
  const mcpConfigPath = join(work, "mcp.json");
  const clones: string[] = [];

  const freshClone = async (): Promise<{ root: string; branch: string }> => {
    const root = join(work, `repo-${clones.length + 1}`);
    clones.push(root);
    const { branch } = await clone(opts.remote!, root);
    log(`cloned ${opts.remote} (${branch}) into ${root}`);
    return { root, branch };
  };

  try {
    const agent = agentNamed(deps.agents, opts.agent);
    const first = opts.here === undefined ? await freshClone() : await checkoutHere(opts.here, log);
    let settings: RunSettings;
    try {
      settings = await deps.settings({ agent, opts, root: first.root, codeRoot: deps.codeRoot, log });
    } catch (err) {
      throw new RunFailure((err as Error).message);
    }
    const { today, instructions, meeting, identity } = settings;
    const run = { ...opts, today };
    const prepared = agent.prepare({ root: first.root, today, meeting, input: opts.input });
    if (prepared === null) {
      log("nothing to do");
      summary.status = "nothing-to-do";
      return summary;
    }

    // The checks run after the model; a missing one would fail the run only then, after its cost. A dry run runs none.
    const missing = opts.dryRun ? [] : missingChecks([...tools.indexes, ...tools.checks]);
    if (missing.length) {
      throw new RunFailure(
        `missing check program(s): ${missing.join(", ")}. The repository's tools provide ${CHECK_TOOLS}; on Windmill the host builds them into the checkout's .local/tools`,
      );
    }
    writeFileSync(mcpConfigPath, JSON.stringify(settings.mcp), {
      mode: 0o600,
    });
    const args = buildClaudeArgs({
      prompt: prepared.prompt,
      instructions,
      model: agent.model,
      tools: [...agent.tools, ...settings.mcpTools],
      mcpConfigPath,
      schema: agent.schema === undefined ? undefined : readRepoFile(deps.codeRoot, agent.schema, "schema"),
    });

    if (opts.dryRun) {
      print(`prompt:\n${prepared.prompt}\n`);
      print(`claude args:\n${JSON.stringify(["claude", ...args], null, 2)}`);
      summary.status = "dry-run";
      return summary;
    }

    let baseline = await takeBaseline(first.root, tools, log);
    const request = { agent, cwd: first.root, prompt: prepared.prompt, args };
    let result = await deps.model.run(request);
    if (!result.ok && result.limited && deps.fallback) {
      log(`model: usage limit reached (${result.error ?? "no detail"}); running on the fallback`);
      await resetClone(first.root, "before the fallback");
      result = await deps.fallback.run(request);
      summary.fallback = "usage-limit";
    }
    summary.cost = result.cost ?? null;
    log(`model: turns=${result.turns ?? "?"} cost_usd=${result.cost ?? "?"}`);
    if (!result.ok) throw new RunFailure(`model failed: ${result.error ?? "unknown error"}`);
    summary.output = result.output ?? null;

    const { created, violations } = checkModelChanges(await status(first.root, { ignored: true }), agent.writes);
    summary.created = created;
    if (violations.length > 0) throw new RunFailure(`write scope violated by the model:\n${violations.join("\n")}`);
    const outcome: Outcome = {
      files: new Map(created.map((path) => [path, readFileSync(join(first.root, path))])),
      output: result.output,
    };

    let target = first;
    for (let attempt = 1; ; attempt++) {
      if (attempt > 1) {
        target = await freshClone();
        // The findings are compared on the base the commit is made on: the remote's new state may have its own.
        baseline = await takeBaseline(target.root, tools, log);
        replayCreated(target.root, outcome.files);
      }
      const { committed, notices, preexisting } = await finishAndCommit(agent, run, meeting, identity, target.root, created, outcome.output, tools, baseline, log);
      if (notices.length > 0) summary.notices = notices;
      if (Object.keys(preexisting).length > 0) summary.preexisting = preexisting;
      if (!committed) {
        log("no changes; nothing to commit");
        summary.status = "no-changes";
        return summary;
      }
      if (opts.here !== undefined) {
        log(`committed in ${target.root} (${target.branch}); not pushed`);
        summary.status = "committed";
        return summary;
      }
      const pushed = await push(target.root, target.branch);
      if (pushed.ok) {
        log(`pushed to ${target.branch}`);
        summary.status = "pushed";
        return summary;
      }
      if (!pushed.rejected) throw new RunFailure(`push failed: ${pushed.error}`);
      log(`push rejected (attempt ${attempt} of ${MAX_PUSH_ATTEMPTS}): the remote moved on`);
      if (attempt >= MAX_PUSH_ATTEMPTS) throw new RunFailure(`push rejected after ${MAX_PUSH_ATTEMPTS} attempts`);
    }
  } catch (err) {
    summary.status = "failed";
    summary.error = err instanceof Error ? err.message : String(err);
    log(`failed: ${summary.error}`);
    await deps.notifier.notify(summary);
    return summary;
  } finally {
    rmSync(mcpConfigPath, { force: true });
    if (opts.keep && clones.length > 0) log(`kept clone(s): ${clones.join(", ")}`);
    else rmSync(work, { recursive: true, force: true });
  }
}

/** --here: the checkout's top and branch, refused unless it is clean (ignored files included). */
async function checkoutHere(dir: string, log: (line: string) => void): Promise<{ root: string; branch: string }> {
  const top = await exec(["git", "rev-parse", "--show-toplevel"], dir);
  if (top.code !== 0) throw new RunFailure(`--here: ${dir} is not in a git checkout`);
  const root = top.stdout.trim();
  const dirty = await status(root, { ignored: true });
  if (dirty.length > 0) {
    throw new RunFailure(
      `--here needs a clean checkout, ignored files included; ${root} has ${dirty.length} change(s), such as ${dirty[0]!.path} (git status --ignored)`,
    );
  }
  const head = await exec(["git", "symbolic-ref", "--short", "HEAD"], root);
  const branch = head.code === 0 ? head.stdout.trim() : "HEAD";
  log(`working in ${root} (${branch})`);
  return { root, branch };
}

/** finish, scope check, indexes and checks, scope check again, commit. `committed` is false when nothing changed. */
async function finishAndCommit(
  agent: AgentDefinition,
  opts: RunOptions & { today: string },
  meeting: RunMeeting | undefined,
  identity: Identity,
  root: string,
  created: string[],
  output: unknown,
  tools: Checks,
  baseline: Findings[],
  log: (line: string) => void,
): Promise<{ committed: boolean; notices: string[]; preexisting: Record<string, number> }> {
  let notices: string[] = [];
  const preexisting: Record<string, number> = {};
  if (agent.finish) {
    try {
      notices = agent.finish({ root, today: opts.today, meeting, input: opts.input, created, output })?.notices ?? [];
    } catch (err) {
      throw new RunFailure(`finish failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  for (const notice of notices) log(`notice: ${notice}`);
  await assertScope(root, agent, "finish");
  await runIndexes(root, tools.indexes, "", log);
  for (const [i, cmd] of tools.checks.entries()) {
    const findings = await runCheck(root, cmd, "");
    const before = baseline[i]!;
    const fresh = [...findings].filter((line) => !before.has(line));
    const old = findings.size - fresh.length;
    const name = basename(cmd[0]!);
    preexisting[name] = (preexisting[name] ?? 0) + old;
    if (fresh.length > 0) {
      const had = old === 0 ? "" : ` (${old} more ${old === 1 ? "was" : "were"} there before this run)`;
      throw new RunFailure(`${cmd.join(" ")} found ${plural(fresh.length, "new finding")}${had}:\n${head(fresh)}`);
    }
    if (old === 0) {
      log(`ok: ${cmd.join(" ")}`);
      continue;
    }
    // Logged every run; the summary carries only the count.
    log(`${cmd.join(" ")}: ${plural(old, "pre-existing finding")}, none new:\n${head([...findings])}`);
  }
  await assertScope(root, agent, "the indexes and checks");
  return { committed: await commitAll(root, commitMessage(agent.name, created), identity), notices, preexisting };
}

/** A check's findings: its stdout lines. */
type Findings = Set<string>;

/**
 * The baseline: each check's findings on the clone as it is, after the indexes (so the checks see what they will
 * see after finish). The clone is then reset, so the model starts from it untouched, and --here leaves the checkout as
 * it was, even when the baseline fails. A check or index that can't run fails the run here, before the model's cost.
 */
async function takeBaseline(root: string, tools: Checks, log: (line: string) => void): Promise<Findings[]> {
  if (tools.checks.length === 0) return [];
  try {
    await runIndexes(root, tools.indexes, " before the model", log);
    const baseline: Findings[] = [];
    for (const cmd of tools.checks) {
      const findings = await runCheck(root, cmd, " before the model");
      log(`baseline: ${cmd.join(" ")}: ${plural(findings.size, "finding")}`);
      baseline.push(findings);
    }
    return baseline;
  } finally {
    await resetClone(root, "after the baseline");
  }
}

async function runIndexes(root: string, indexes: string[][], when: string, log: (line: string) => void): Promise<void> {
  for (const cmd of indexes) {
    const r = await exec(cmd, root);
    if (r.code !== 0) throw new RunFailure(`${cmd.join(" ")} failed${when} (exit ${r.code}):\n${tail(`${r.stdout}\n${r.stderr}`)}`);
    log(`ok: ${cmd.join(" ")}`);
  }
}

/** A check's findings (exit 1, one per stdout line; none on exit 0). Any other exit, or 1 with none, fails the run. */
async function runCheck(root: string, cmd: string[], when: string): Promise<Findings> {
  const r = await exec(cmd, root);
  const findings = new Set(r.stdout.split("\n").filter((line) => line.trim() !== ""));
  if (r.code === 0) return new Set();
  if (r.code === 1 && findings.size > 0) return findings;
  const why = r.code === 1 ? "exit 1 without a finding on stdout" : `exit ${r.code}`;
  const hint = r.code === 2 ? `\n(the checks print their findings with --findings: ${CHECK_TOOLS})` : "";
  throw new RunFailure(`${cmd.join(" ")} failed${when} (${why}):\n${tail(`${r.stdout}\n${r.stderr}`)}${hint}`);
}

function plural(n: number, what: string): string {
  return `${n} ${what}${n === 1 ? "" : "s"}`;
}

/** The first lines of a list, and how many more. */
function head(lines: string[], max = 20): string {
  const more = lines.length > max ? `\n(and ${lines.length - max} more)` : "";
  return lines.slice(0, max).join("\n") + more;
}

async function assertScope(root: string, agent: AgentDefinition, after: string): Promise<void> {
  const violations = checkFinishChanges(await status(root), agent.writes);
  if (violations.length > 0) throw new RunFailure(`write scope violated after ${after}:\n${violations.join("\n")}`);
}

/**
 * Discards whatever a stopped model or the baseline left in the clone: tracked changes and untracked files, ignored
 * ones included. Submodules (the patterns) are left as they are.
 */
async function resetClone(root: string, when: string): Promise<void> {
  for (const cmd of [["git", "reset", "--hard", "--quiet", "HEAD"], ["git", "clean", "-fdxq"]]) {
    const r = await exec(cmd, root);
    if (r.code !== 0) throw new RunFailure(`${cmd.join(" ")} failed ${when}: ${r.stderr.trim()}`);
  }
}

/** Writes the model's files into a fresh clone; one that already exists there is a conflict. */
function replayCreated(root: string, files: Map<string, Buffer>): void {
  const clashes = [...files.keys()].filter((path) => existsSync(join(root, path)));
  if (clashes.length > 0) throw new RunFailure(`conflict: created file(s) now exist on the remote:\n${clashes.join("\n")}`);
  for (const [path, content] of files) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

export function commitMessage(agent: string, created: string[]): string {
  if (created.length === 0) return `${agent}: update notes`;
  const subject = `${agent}: create ${created.length} file${created.length === 1 ? "" : "s"}`;
  return `${subject}\n\nCreated:\n${created.map((c) => `- ${c}`).join("\n")}\n`;
}

function readRepoFile(root: string, path: string, what: string): string {
  try {
    return readFileSync(join(root, path), "utf8");
  } catch {
    throw new RunFailure(`the agent's ${what} file ${path} is missing from the runner's checkout`);
  }
}

function tail(text: string, lines = 20): string {
  return text.trim().split("\n").slice(-lines).join("\n");
}
