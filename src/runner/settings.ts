/**
 * What a run takes from the repository it runs on: meeting-kit.yaml and the files it names, read from the run's own
 * clone (or --here checkout), so a config change reaches the next run with the content at the same commit. The runner
 * (./runner.ts) gets these through its `settings` dependency and reads no config itself: it stays a generic scoped
 * agent run (clone, model, scope, finish, checks, commit, push with replay).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentDefinition, RunMeeting } from "../agents/types.ts";
import { type AgentName, loadConfig, type MeetingKitConfig } from "../config/config.ts";
import { todayIn } from "../meetings/calendar.ts";
import type { McpClient } from "../meetings/mcp.ts";
import { CalendarSetupError, calendarClient, findMeeting, MeetingNotFound } from "../meetings/meetings.ts";
import { filterMcpConfig, type McpConfig, mcpAllowedTools, mcpConfigFrom } from "./claude.ts";
import type { RunOptions } from "./cli.ts";
import type { Identity } from "./git.ts";
import { composeInstructions } from "./instructions.ts";

export interface RunSettings {
  /** Author and committer of the run's commit. */
  identity: Identity;
  /** YYYY-MM-DD: --today, else today in the repository's time zone. */
  today: string;
  /** The system prompt's instructions: the kit's template, filled, and the repository's appendix. */
  instructions: string;
  /** --meeting, read from the calendar now. */
  meeting?: RunMeeting;
  /** claude's MCP config, narrowed to the agent's servers. */
  mcp: McpConfig;
  /** The --allowedTools entries the repository grants on those servers. */
  mcpTools: string[];
}

export interface SettingsRequest {
  agent: AgentDefinition;
  opts: RunOptions;
  /** The run's clone (or --here checkout). */
  root: string;
  /** The kit's checkout: the instruction template is read here. */
  codeRoot: string;
  log: (line: string) => void;
}

/** A setting the run can't start without; its message is the run's error. */
export class SettingsError extends Error {}

export type Settings = (request: SettingsRequest) => Promise<RunSettings>;

export interface MeetingKitSettingsDeps {
  /** The calendar server's client, for --meeting. Defaults to the config's calendar server and process.env's key. */
  calendar?: (config: MeetingKitConfig) => McpClient;
  /** For "today" when the run is given no --today: defaults to the clock. */
  now?: () => Date;
}

/** The run's settings from meeting-kit.yaml in its clone. */
export function meetingKitSettings(deps: MeetingKitSettingsDeps = {}): Settings {
  return async ({ agent, opts, root, codeRoot, log }) => {
    const config = readConfig(root);
    if (!(config.agents as string[]).includes(opts.agent)) {
      throw new SettingsError(`${opts.agent} is not enabled in meeting-kit.yaml (agents: ${config.agents.join(", ") || "none"})`);
    }
    const instructions = composeInstructions(
      readFile(codeRoot, agent.instructions, `the agent's instructions file ${agent.instructions} is missing from the runner's checkout`),
      config,
      readAppendix(root, config.instructions[opts.agent as AgentName]),
    );
    const meeting = opts.meeting === undefined ? undefined : await resolveMeeting(opts, config, deps, log);
    // The servers from meeting-kit.yaml, unless the caller gave a config file.
    const mcp = readMcpConfig(opts.mcpConfigPath) ?? mcpConfigFrom(config);
    return {
      identity: config.identity,
      today: opts.today ?? todayIn(config.timezone, deps.now?.()),
      instructions,
      meeting,
      mcp: filterMcpConfig(mcp, agent.mcpServers),
      mcpTools: mcpAllowedTools(config.mcp.servers, agent.mcpServers),
    };
  };
}

/** --meeting, read from the calendar now: the meeting the ID names, with --why. */
async function resolveMeeting(opts: RunOptions, config: MeetingKitConfig, deps: MeetingKitSettingsDeps, log: (line: string) => void): Promise<RunMeeting> {
  let found;
  try {
    const client = (deps.calendar ?? ((c) => calendarClient(c, process.env)))(config);
    found = await findMeeting(client, config, opts.meeting!);
  } catch (err) {
    if (err instanceof MeetingNotFound || err instanceof CalendarSetupError) throw new SettingsError(err.message);
    throw new SettingsError(`cannot read meeting ${opts.meeting} from the calendar ${config.calendar.id}: ${(err as Error).message}`);
  }
  log(`meeting ${found.id}: ${found.title} at ${found.start}`);
  return opts.why === undefined ? found : { ...found, why: opts.why };
}

function readMcpConfig(path: string | undefined): unknown {
  if (path === undefined) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    // Never echo the file: it may hold credentials.
    throw new SettingsError(`cannot read the MCP config at ${path}: ${err instanceof SyntaxError ? "not valid JSON" : (err as Error).message}`);
  }
}

function readFile(root: string, path: string, missing: string): string {
  try {
    return readFileSync(join(root, path), "utf8");
  } catch {
    throw new SettingsError(missing);
  }
}

function readConfig(root: string): MeetingKitConfig {
  try {
    return loadConfig(root);
  } catch (err) {
    throw new SettingsError((err as Error).message);
  }
}

/** The repository's appendix to the agent's instructions, if meeting-kit.yaml names one; it must exist. */
function readAppendix(root: string, path: string | undefined): { path: string; text: string } | undefined {
  if (path === undefined) return undefined;
  return {
    path,
    text: readFile(root, path, `meeting-kit.yaml names ${path} as instructions for this agent, but it is missing from the repository`),
  };
}
