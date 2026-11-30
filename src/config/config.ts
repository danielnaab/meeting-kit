/**
 * meeting-kit.yaml: what a consuming repository tells the kit about itself.
 *
 * The kit is content-neutral. Everything that names a person, an organization, a calendar, a server, or a deployment
 * lives in the consuming repository's `meeting-kit.yaml` (this module reads and validates it) and in the instruction
 * appendices it points to. Two readers:
 *
 *   - the runner, at run time, from its fresh clone of the repository: owner, organization, timezone, calendar,
 *     identity, agents, instructions (so a config change reaches the next run with the content, at the same commit);
 *   - `meeting-kit render`, at authoring time, into the repository's committed `windmill/` tree and Forgejo
 *     workflow: timezone, mcp, windmill, forgejo (the schedules and their zone, the runner script's settings).
 *
 * docs/config.md says which part reads which field.
 *
 * `version` is the config's own major version. A kit release that changes the shape incompatibly bumps it and says
 * how to migrate in CHANGELOG.md (an **Upgrading** subsection). Unknown keys are errors, so a typo never silently does nothing.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const CONFIG_FILE = "meeting-kit.yaml";
export const CONFIG_VERSION = 2;
export const AGENTS = ["meeting-synthesis", "meeting-triage", "meeting-briefing"] as const;
export type AgentName = (typeof AGENTS)[number];

/** The tools an agent given this server may call: every tool (`"all"`, for a read-only endpoint), or these. */
export type McpTools = "all" | string[];

export interface McpServer {
  url: string;
  /** As the server names them (`Calendar__events`); the runner grants `mcp__<key>__<tool>`, or `mcp__<key>` for all. */
  tools: McpTools;
}

export interface MeetingKitConfig {
  version: 2;
  /** The person whose work the vault holds: `name` in full, `short` as the instructions address them. */
  owner: { name: string; short: string };
  /** Whose work this is ("Example Co"): the instructions keep the vault to it. */
  organization: string;
  /** IANA zone the agents' "today" and the schedules use. */
  timezone: string;
  /** The agents this repository runs (default: all). */
  agents: AgentName[];
  /** Commit author and committer of the agents' commits. */
  identity: { name: string; email: string };
  /** Per-agent Markdown, relative to the repository root, appended to the kit's instructions. */
  instructions: Partial<Record<AgentName, string>>;
  /**
   * The calendar the briefings read (an id the calendar MCP server understands), and the calendar server's tool that
   * lists one day of it (docs/config.md, "The calendar tool"): the calendar gate and `meeting-kit meetings` call it.
   */
  calendar: { id: string; tool: string };
  /**
   * MCP servers the agents may be given, by the key an agent asks for (calendar, contacts, records), each with the
   * tools an agent may call there. Each gets the header `apiKey.header: ${<apiKey.env>}`; the value is read from the
   * Windmill variable `apiKey.variable`.
   */
  mcp: {
    servers: Record<string, McpServer>;
    apiKey: { header: string; variable: string; env: string };
  };
  windmill: WindmillConfig;
  /** The Forgejo Actions workflow `render` writes (docs/forgejo.md). Absent: none. */
  forgejo?: ForgejoConfig;
}

export interface ForgejoConfig {
  /** The workflow's name and file: .forgejo/workflows/<workflow>.yaml. */
  workflow: string;
  /** The runs-on label of the host runner that has pot and nix. */
  runner: string;
  /** The repository's tools flake (a `path:` flake inside it), whose `tools` package has meeting-kit and meeting-write-scope. */
  toolsFlake: string;
  /** Where a landed run is pushed (`remote`, over SSH), with the deploy key and known_hosts from these Actions secrets. */
  push: { remote: string; keySecret: string; knownHostsSecret: string };
  /** Six-field cron expressions in `timezone`, as windmill.schedules (their default); the workflow's are UTC. */
  schedules: { synthesis: string; workdayStart: string };
  /** A command on the runner's PATH that sends an alert (docs/forgejo.md). Absent: notices go to the job log. */
  alertCommand?: string;
  /** false: manual runs only (no schedule, no push trigger), for a cutover. Default: true. */
  scheduled: boolean;
}

export interface WindmillConfig {
  /** The folder the rendered tree is pushed to: f/<folder>/. Its variables live there too. */
  folder: string;
  /** Where the agent worker mounts the repository's checkout (read-only). */
  mount: string;
  /** claude's config dir under the worker's persistent home. */
  claudeConfigDir: string;
  /** Six-field Windmill cron expressions, in `timezone`. */
  schedules: { synthesis: string; workdayStart: string };
  /** Push-triggered synthesis: an HTTP route for a Forgejo push webhook. Absent: schedule only. */
  webhook?: { route: string; signatureHeader: string };
  /**
   * When the Claude account hits its usage limit, rerun the model once on an Anthropic-compatible gateway:
   * `baseUrl` its Anthropic API base URL, `variable` the Windmill variable holding its key (sent as the bearer token),
   * `header` optionally a header that also carries the key. Absent: a usage limit fails the run.
   */
  modelFallback?: { baseUrl: string; variable: string; header?: string };
}

export class ConfigError extends Error {}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

class Reader {
  errors: string[] = [];
  obj(v: unknown, path: string, keys: string[]): Obj {
    if (!isObj(v)) {
      this.errors.push(`${path}: must be a mapping`);
      return {};
    }
    for (const k of Object.keys(v)) if (!keys.includes(k)) this.errors.push(`${path}.${k}: unknown key`);
    return v;
  }
  str(o: Obj, key: string, path: string, opts: { pattern?: RegExp; hint?: string; fallback?: string } = {}): string {
    const v = o[key];
    if (v === undefined && opts.fallback !== undefined) return opts.fallback;
    if (typeof v !== "string" || !v.trim()) {
      this.errors.push(`${path}.${key}: must be a non-empty string`);
      return "";
    }
    if (opts.pattern && !opts.pattern.test(v)) this.errors.push(`${path}.${key}: ${opts.hint ?? `must match ${opts.pattern}`}`);
    return v;
  }
}

const CRON6 = /^\S+( \S+){5}$/;
const TOOL = /^[A-Za-z0-9_.-]+$/;

/** Validate a parsed meeting-kit.yaml. Throws ConfigError listing every problem. */
export function parseConfig(raw: unknown, source = CONFIG_FILE): MeetingKitConfig {
  const r = new Reader();
  const top = r.obj(raw, source, [
    "version", "owner", "organization", "timezone", "agents", "identity", "instructions", "calendar", "mcp", "windmill", "forgejo",
  ]);
  if (top.version === 1) {
    r.errors.push(
      `${source}.version: 1 is the format before meeting-kit v0.7.0; move to version ${CONFIG_VERSION} with the kit's CHANGELOG (v0.7.0, Upgrading): add calendar.tool and mcp.servers.<key>.tools`,
    );
  } else if (top.version !== CONFIG_VERSION) {
    r.errors.push(`${source}.version: must be ${CONFIG_VERSION} (this kit reads version ${CONFIG_VERSION})`);
  }
  const owner = r.obj(top.owner, `${source}.owner`, ["name", "short"]);
  const identity = r.obj(top.identity, `${source}.identity`, ["name", "email"]);
  const calendar = r.obj(top.calendar, `${source}.calendar`, ["id", "tool"]);
  const mcp = r.obj(top.mcp, `${source}.mcp`, ["servers", "apiKey"]);
  const servers = r.obj(mcp.servers, `${source}.mcp.servers`, Object.keys(isObj(mcp.servers) ? mcp.servers : {}));
  // One value in use each, so each has a default (a field is required only once a second value exists).
  const apiKey = mcp.apiKey === undefined ? {} : r.obj(mcp.apiKey, `${source}.mcp.apiKey`, ["header", "variable", "env"]);
  const wm = r.obj(top.windmill, `${source}.windmill`, ["folder", "mount", "claudeConfigDir", "schedules", "webhook", "modelFallback"]);
  const schedules = r.obj(wm.schedules, `${source}.windmill.schedules`, ["synthesis", "workdayStart"]);

  let agents: AgentName[] = [...AGENTS];
  if (top.agents !== undefined) {
    if (!Array.isArray(top.agents) || top.agents.some((a) => !(AGENTS as readonly unknown[]).includes(a))) {
      r.errors.push(`${source}.agents: must be a list of ${AGENTS.join(", ")}`);
    } else agents = top.agents as AgentName[];
  }

  const instructions: Partial<Record<AgentName, string>> = {};
  if (top.instructions !== undefined) {
    const ins = r.obj(top.instructions, `${source}.instructions`, [...AGENTS]);
    for (const [k, v] of Object.entries(ins)) {
      if (typeof v !== "string" || !v.trim() || v.startsWith("/") || v.split("/").includes("..")) {
        r.errors.push(`${source}.instructions.${k}: must be a path inside the repository`);
      } else instructions[k as AgentName] = v;
    }
  }

  const serverMap: Record<string, McpServer> = {};
  for (const [k, v] of Object.entries(servers)) {
    if (!/^[a-z][a-z0-9_-]*$/.test(k)) r.errors.push(`${source}.mcp.servers.${k}: key must be [a-z][a-z0-9_-]*`);
    const at = `${source}.mcp.servers.${k}`;
    const s = r.obj(v, at, ["url", "tools"]);
    let tools: McpTools = [];
    if (s.tools === "all") tools = "all";
    else if (Array.isArray(s.tools) && s.tools.length > 0 && s.tools.every((t) => typeof t === "string" && TOOL.test(t))) {
      tools = s.tools as string[];
    } else {
      r.errors.push(`${at}.tools: must be "all" (every tool: only for a read-only server) or a list of the server's tool names`);
    }
    serverMap[k] = { url: r.str(s, "url", at, { pattern: /^https?:\/\//, hint: "must be an http(s) URL" }), tools };
  }

  let webhook: WindmillConfig["webhook"];
  if (wm.webhook !== undefined) {
    const w = r.obj(wm.webhook, `${source}.windmill.webhook`, ["route", "signatureHeader"]);
    webhook = {
      route: r.str(w, "route", `${source}.windmill.webhook`, { pattern: /^[a-z0-9][a-z0-9_/-]*$/, hint: "must be a route path like my-vault/meeting-push" }),
      signatureHeader: r.str(w, "signatureHeader", `${source}.windmill.webhook`, { fallback: "X-Forgejo-Signature" }),
    };
  }

  let modelFallback: WindmillConfig["modelFallback"];
  if (wm.modelFallback !== undefined) {
    const at = `${source}.windmill.modelFallback`;
    const f = r.obj(wm.modelFallback, at, ["baseUrl", "variable", "header"]);
    modelFallback = {
      baseUrl: r.str(f, "baseUrl", at, { pattern: /^https:\/\/\S+$/, hint: "must be an https URL" }),
      variable: r.str(f, "variable", at, { pattern: /^[a-z0-9_]+$/, hint: "must be a variable name under the folder, [a-z0-9_]" }),
      ...(f.header !== undefined
        ? { header: r.str(f, "header", at, { pattern: /^[A-Za-z0-9-]+$/, hint: "must be an HTTP header name" }) }
        : {}),
    };
  }

  let forgejo: ForgejoConfig | undefined;
  if (top.forgejo !== undefined) {
    const at = `${source}.forgejo`;
    const f = r.obj(top.forgejo, at, ["workflow", "runner", "toolsFlake", "push", "schedules", "alertCommand", "scheduled"]);
    const push = r.obj(f.push ?? {}, `${at}.push`, ["remote", "keySecret", "knownHostsSecret"]);
    const fs = r.obj(f.schedules ?? {}, `${at}.schedules`, ["synthesis", "workdayStart"]);
    const secret = { pattern: /^[A-Z][A-Z0-9_]*$/, hint: "must be a secret name, [A-Z0-9_]" };
    const cron = (key: "synthesis" | "workdayStart") =>
      r.str(fs, key, `${at}.schedules`, {
        pattern: CRON6,
        hint: "must be a six-field cron expression",
        ...(typeof schedules[key] === "string" ? { fallback: schedules[key] as string } : {}),
      });
    if (f.scheduled !== undefined && typeof f.scheduled !== "boolean") r.errors.push(`${at}.scheduled: must be true or false`);
    forgejo = {
      workflow: r.str(f, "workflow", at, { pattern: /^[a-z0-9][a-z0-9_-]*$/, hint: "must be a file name, [a-z0-9_-]", fallback: "meeting-agents" }),
      runner: r.str(f, "runner", at, { pattern: /^[A-Za-z0-9_.:-]+$/, hint: "must be a runner label, [A-Za-z0-9_.:-]" }),
      toolsFlake: r.str(f, "toolsFlake", at, {
        pattern: /^(?!\/)(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9_./-]+$/,
        hint: "must be a directory inside the repository, like nix/agent-tools",
        fallback: "nix/agent-tools",
      }),
      push: {
        remote: r.str(push, "remote", `${at}.push`, { pattern: /^\S+$/, hint: "must be a git remote URL" }),
        keySecret: r.str(push, "keySecret", `${at}.push`, { ...secret, fallback: "MEETING_DEPLOY_KEY" }),
        knownHostsSecret: r.str(push, "knownHostsSecret", `${at}.push`, { ...secret, fallback: "KNOWN_HOSTS" }),
      },
      schedules: { synthesis: cron("synthesis"), workdayStart: cron("workdayStart") },
      scheduled: f.scheduled === undefined ? true : f.scheduled === true,
      ...(f.alertCommand !== undefined
        ? { alertCommand: r.str(f, "alertCommand", at, { pattern: /^[A-Za-z0-9_.\/+-]+$/, hint: "must be a command name or path, without arguments" }) }
        : {}),
    };
  }

  const config: MeetingKitConfig = {
    version: 2,
    owner: { name: r.str(owner, "name", `${source}.owner`), short: r.str(owner, "short", `${source}.owner`) },
    organization: r.str(top, "organization", source),
    timezone: r.str(top, "timezone", source, { pattern: /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/, hint: "must be an IANA zone like America/Chicago" }),
    agents,
    identity: {
      name: r.str(identity, "name", `${source}.identity`),
      email: r.str(identity, "email", `${source}.identity`, { pattern: /^[^@\s]+@[^@\s]+$/, hint: "must be an email address" }),
    },
    instructions,
    calendar: {
      id: r.str(calendar, "id", `${source}.calendar`),
      tool: r.str(calendar, "tool", `${source}.calendar`, { pattern: TOOL, hint: "must be a tool name, as the calendar server names it" }),
    },
    mcp: {
      servers: serverMap,
      apiKey: {
        header: r.str(apiKey, "header", `${source}.mcp.apiKey`, { fallback: "X-API-Key" }),
        variable: r.str(apiKey, "variable", `${source}.mcp.apiKey`, { pattern: /^[a-z0-9_]+$/, hint: "must be a variable name under the folder, [a-z0-9_]", fallback: "mcp_api_key" }),
        env: r.str(apiKey, "env", `${source}.mcp.apiKey`, { pattern: /^[A-Z][A-Z0-9_]*$/, hint: "must be an environment variable name", fallback: "MCP_API_KEY" }),
      },
    },
    windmill: {
      folder: r.str(wm, "folder", `${source}.windmill`, { pattern: /^[a-z0-9_]+$/, hint: "must be a Windmill folder name, [a-z0-9_]" }),
      mount: r.str(wm, "mount", `${source}.windmill`, { pattern: /^\/\S+$/, hint: "must be an absolute path" }),
      claudeConfigDir: r.str(wm, "claudeConfigDir", `${source}.windmill`, {
        pattern: /^[\w.-]+$/,
        hint: "must be a directory name",
        fallback: `.claude-${typeof wm.folder === "string" ? wm.folder.replaceAll("_", "-") : "meeting-kit"}`,
      }),
      schedules: {
        synthesis: r.str(schedules, "synthesis", `${source}.windmill.schedules`, { pattern: CRON6, hint: "must be a six-field cron expression" }),
        workdayStart: r.str(schedules, "workdayStart", `${source}.windmill.schedules`, { pattern: CRON6, hint: "must be a six-field cron expression" }),
      },
      ...(webhook ? { webhook } : {}),
      ...(modelFallback ? { modelFallback } : {}),
    },
    ...(forgejo ? { forgejo } : {}),
  };
  if (r.errors.length) throw new ConfigError(`invalid ${source}:\n  ${r.errors.join("\n  ")}`);
  return config;
}

/** Read and validate <root>/meeting-kit.yaml. */
export function loadConfig(root: string): MeetingKitConfig {
  const path = join(root, CONFIG_FILE);
  if (!existsSync(path)) {
    throw new ConfigError(`${CONFIG_FILE} is missing at ${root}: a repository that uses meeting-kit describes itself there (see the kit's docs/config.md)`);
  }
  let raw: unknown;
  try {
    raw = Bun.YAML.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new ConfigError(`${CONFIG_FILE} is not valid YAML: ${(err as Error).message}`);
  }
  return parseConfig(raw);
}
