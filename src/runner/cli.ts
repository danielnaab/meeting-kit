/** Command-line parsing for `meeting-kit run <agent> [options]` (src/runner/run.ts). */
import { parseMeetingId } from "../meetings/meetings.ts";

export interface RunOptions {
  agent: string;
  /** --meeting: a meeting ID from `meeting-kit meetings` (<date>/<uid>), checked for shape only. */
  meeting?: string;
  /** --why: one line on why the meeting gets a briefing; only with --meeting. */
  why?: string;
  /** The --input JSON, parsed: the calendar gate's day, for meeting-triage. */
  input?: unknown;
  dryRun: boolean;
  /** Keep the clone instead of removing it at the end. */
  keep: boolean;
  /** The repository to clone; absent with --here. */
  remote?: string;
  /** The MCP config file; absent, the runner builds it from meeting-kit.yaml `mcp`. */
  mcpConfigPath?: string;
  /** YYYY-MM-DD; absent, today in meeting-kit.yaml `timezone`, read once the run has the config. */
  today?: string;
  /**
   * --here: run in this checkout (the directory the command ran in), commit, and never push: under pot, a
   * `pot dispatch --recipe` clone, whose commits a host step checks (`meeting-kit write-scope`) and pushes.
   */
  here?: string;
}

export const USAGE = [
  "usage: meeting-kit run <agent> [--meeting ID [--why TEXT] | --input JSON] [--dry-run] [--keep] [--remote URL | --here] [--mcp-config PATH] [--today YYYY-MM-DD]",
  "  --meeting ID   meeting-briefing: the meeting, by its ID from `meeting-kit meetings`",
  "  --why TEXT     meeting-briefing: one line on why it gets a briefing (optional)",
  "  --input JSON   meeting-triage: the calendar gate's day (optional)",
  "  --here         run in this checkout, which must be clean; commit, never push",
  "  (from the environment when not given: MEETING_KIT_MEETING, MEETING_KIT_WHY, MEETING_KIT_INPUT, MEETING_KIT_DRY_RUN,",
  "   MEETING_KIT_MCP_CONFIG, MEETING_KIT_REMOTE)",
].join("\n");

/** A variable a recipe's caller sets; empty is unset. */
function fromEnv(env: Record<string, string | undefined>, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value === "" ? undefined : value;
}

export function parseArgs(
  argv: string[],
  env: Record<string, string | undefined>,
  cwd = process.cwd(),
): RunOptions {
  const positional: string[] = [];
  const values: Record<string, string> = {};
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--dry-run" || arg === "--keep" || arg === "--here") flags.add(arg);
    else if (["--meeting", "--why", "--input", "--remote", "--mcp-config", "--today"].includes(arg)) {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} needs a value\n${USAGE}`);
      values[arg] = value;
    } else if (arg.startsWith("-")) throw new Error(`unknown option ${arg}\n${USAGE}`);
    else positional.push(arg);
  }
  if (positional.length !== 1) throw new Error(USAGE);

  // A recipe's words are fixed (pot dispatch --recipe), so its caller's inputs come as variables: a flag wins.
  const meetingFlag = values["--meeting"];
  const meeting = meetingFlag ?? fromEnv(env, "MEETING_KIT_MEETING");
  const whyFlag = values["--why"];
  const why = whyFlag ?? fromEnv(env, "MEETING_KIT_WHY");
  const whyName = whyFlag !== undefined ? "--why" : "MEETING_KIT_WHY";
  const inputFlag = values["--input"];
  const inputText = inputFlag ?? fromEnv(env, "MEETING_KIT_INPUT");
  const inputName = inputFlag !== undefined ? "--input" : "MEETING_KIT_INPUT";
  if (meeting !== undefined && !parseMeetingId(meeting)) {
    const what = meetingFlag !== undefined ? "--meeting" : "MEETING_KIT_MEETING";
    throw new Error(`${what} ${meeting} is not a meeting ID (<date>/<uid>); list the IDs with: meeting-kit meetings`);
  }
  if (meeting !== undefined && inputText !== undefined) throw new Error(`--meeting or --input, not both\n${USAGE}`);
  if (why !== undefined && meeting === undefined) throw new Error(`${whyName} goes with --meeting\n${USAGE}`);
  if (why !== undefined && (/[\r\n]/.test(why) || !why.trim())) throw new Error(`${whyName} must be one line of text`);

  let input: unknown;
  if (inputText !== undefined) {
    try {
      input = JSON.parse(inputText);
    } catch {
      throw new Error(`${inputName} is not valid JSON`);
    }
  }
  const today = values["--today"];
  if (today !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(today)) throw new Error(`--today must be YYYY-MM-DD, not ${today}`);
  const dryEnv = fromEnv(env, "MEETING_KIT_DRY_RUN");
  if (dryEnv !== undefined && !["true", "1", "false", "0"].includes(dryEnv)) {
    throw new Error(`MEETING_KIT_DRY_RUN is true, 1, false or 0, not ${dryEnv}`);
  }
  const here = flags.has("--here");
  if (here && values["--remote"] !== undefined) throw new Error(`--here or --remote, not both\n${USAGE}`);
  if (here && flags.has("--keep")) throw new Error("--keep goes with a clone; --here works in this checkout, which stays");
  const remote = here ? undefined : (values["--remote"] ?? env.MEETING_KIT_REMOTE);
  if (!here && !remote) throw new Error("no remote: pass --remote or set MEETING_KIT_REMOTE (or --here, to run in this checkout)");

  return {
    agent: positional[0]!,
    meeting,
    why,
    input,
    dryRun: flags.has("--dry-run") || dryEnv === "true" || dryEnv === "1",
    keep: flags.has("--keep"),
    remote,
    mcpConfigPath: values["--mcp-config"] ?? fromEnv(env, "MEETING_KIT_MCP_CONFIG"),
    today,
    here: here ? cwd : undefined,
  };
}
