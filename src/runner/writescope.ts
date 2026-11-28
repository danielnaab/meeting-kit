/**
 * meeting-kit write-scope --agent NAME BASE..TIP: the host's check of an agent's commits before they are pushed.
 *
 * Under pot, an agent runs in a `pot dispatch --recipe` clone and commits there (`run --here`); the workflow's host
 * steps fetch the commits (`pot review ID --fetch`), run this check, and push only when it passes. It reads git alone,
 * in the checkout it runs in, and holds every commit in the range to the agent's `writes`, as the runner holds the
 * finished clone (scope.ts checkFinishChanges): each commit's own changes, so a change undone later still counts.
 * Renames count as a deletion and a creation. It is a host command: the kit exports no recipe for it.
 *
 * Exit 0: every change is inside the scope. 1: a change is outside it (each named on stderr). 2: usage, an unknown
 * agent, or a range git can't read.
 */
import type { WriteScope } from "../agents/types.ts";
import { exec } from "./git.ts";
import { AGENT_DEFINITIONS, agentNamed, type Agents } from "./registry.ts";
import { type Change, checkFinishChanges } from "./scope.ts";

export const USAGE = "usage: meeting-kit write-scope --agent NAME BASE..TIP";

class RangeError_ extends Error {}

async function git(cwd: string, args: string[]): Promise<string> {
  const r = await exec(["git", ...args], cwd);
  if (r.code !== 0) throw new RangeError_(`git ${args.join(" ")} failed: ${r.stderr.trim()}`);
  return r.stdout;
}

/** Parses `git diff-tree --name-status -z --no-renames` output. */
function parseNameStatus(z: string): Change[] {
  const fields = z.split("\0").filter((f) => f !== "");
  const changes: Change[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const code = fields[i]!;
    const path = fields[i + 1]!;
    changes.push({ kind: code === "A" ? "new" : code === "D" ? "deleted" : "modified", path });
  }
  return changes;
}

/** Each commit in RANGE (BASE..TIP), against WRITES: the violations, in order, each named once. */
export async function checkRange(root: string, writes: WriteScope, range: string): Promise<{ commits: number; violations: string[] }> {
  const commits = (await git(root, ["rev-list", "--reverse", range])).split("\n").filter(Boolean);
  const violations: string[] = [];
  for (const commit of commits) {
    // --root: a commit with no parent shows its whole tree; -m: a merge, against each parent
    const out = await git(root, ["diff-tree", "-r", "-m", "--root", "--no-commit-id", "--name-status", "-z", "--no-renames", commit]);
    for (const v of checkFinishChanges(parseNameStatus(out), writes)) if (!violations.includes(v)) violations.push(v);
  }
  return { commits: commits.length, violations };
}

export interface WriteScopeDeps {
  cwd: string;
  agents?: Agents;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

export async function main(argv: string[], deps: WriteScopeDeps): Promise<number> {
  let agentName: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--agent") agentName = argv[++i];
    else if (arg.startsWith("-")) {
      deps.stderr(`unknown option ${arg}\n${USAGE}`);
      return 2;
    } else positional.push(arg);
  }
  const range = positional[0];
  if (!agentName || positional.length !== 1 || !range || !/^[^.].*[^.]\.\.[^.]/.test(range) || range.includes("...")) {
    deps.stderr(USAGE);
    return 2;
  }
  let writes: WriteScope;
  try {
    writes = agentNamed(deps.agents ?? AGENT_DEFINITIONS, agentName).writes;
  } catch (err) {
    deps.stderr(`write-scope: ${(err as Error).message}`);
    return 2;
  }
  let result;
  try {
    result = await checkRange(deps.cwd, writes, range);
  } catch (err) {
    deps.stderr(`write-scope: ${range}: ${(err as Error).message}`);
    return 2;
  }
  if (result.violations.length > 0) {
    deps.stderr(`write-scope: ${agentName}: ${range} changes paths outside its write scope:\n${result.violations.join("\n")}`);
    return 1;
  }
  const n = result.commits;
  deps.stdout(`write-scope: ${agentName}: ${n} commit${n === 1 ? "" : "s"} in ${range}, inside its write scope`);
  return 0;
}
