/**
 * `meeting-kit render [--root DIR] [--check]`: the kit's Windmill templates (windmill/f/meeting_kit/ in the kit),
 * filled from the repository's meeting-kit.yaml, written into the repository's own committed windmill/ tree:
 *
 *   <root>/windmill/f/<windmill.folder>/   kit-owned: regenerated wholesale, stale files removed
 *   <root>/windmill/README.md               kit-owned: its first line is the marker, naming the folder and the kit
 *                                           version that rendered it; then what the host must provide
 *
 * Everything else under <root>/windmill/ (wmill.yaml, wmill-lock.yaml, other folders) is left alone. The marker is
 * what makes a folder the kit's: render refuses to write into an existing f/<folder>/ the marker doesn't name, and a
 * folder the marker names that is no longer windmill.folder (a rename) is removed by render and flagged by --check.
 * The marker's kit version is informational: --check ignores it, so an upgrade that changes no template needs no
 * render. The host pushes
 * f/<folder>/ from its checkout as it is, so a kit upgrade reaches Windmill only as a reviewed, committed diff.
 * `--check` changes nothing: it lists the drift and exits 1, for the repository's own checks.
 *
 * The rendering is src/render/tree.ts (generic). This module is the meeting-specific half: which config value goes
 * into which placeholder, and which files belong to an optional feature.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AGENTS, ConfigError, loadConfig, type MeetingKitConfig } from "../config/config.ts";
import { drift, fill, renderTemplates, TemplateError, writeTree, type Files } from "../render/tree.ts";
import { kitVersion } from "../version.ts";
import { HELPER_DIR, markedWorkflows, renderForgejo, withoutVersion as workflowWithoutVersion, workflowPath } from "../forgejo/render.ts";

/** The kit's windmill/ directory: templates under f/meeting_kit/, the README template beside them. */
export const KIT_WINDMILL = join(import.meta.dir, "../../windmill");
/** The folder name the templates are written for; rendering replaces `f/meeting_kit/` with `f/<folder>/`. */
export const TEMPLATE_FOLDER = "meeting_kit";
export const README_TEMPLATE = "README.template.md";

/** Template files (paths under f/meeting_kit/) that only exist when `windmill.webhook` is set. */
const WEBHOOK_FILES = [
  "meeting_synthesis/on_push.flow/",
  "meeting_synthesis/on_push.http_trigger.yaml",
  "meeting_synthesis/webhook_auth.resource.yaml",
  "shared/push.ts",
  "shared/push.script.yaml",
];

/**
 * Plain values land inside double-quoted YAML, TS and shell strings, verbatim. Rather than escape for three
 * languages, refuse what any of them would read as more than text.
 */
const PLAIN = /^[^"'\\$`{}\n\r]*$/;
/** Environment names run.sh itself sets or clears: the MCP key must not take one over. */
const RESERVED_ENV = /^(PATH|HOME|TZ|SHELL|IFS|USER|LANG|BASH.*|LD_.*|WM_.*|BASE_.*|CLAUDE_.*|ANTHROPIC_.*|GIT_.*|MEETING_KIT_.*)$/;

/** The placeholder values, from a validated config. Throws ConfigError for a value the templates can't carry. */
export function templateValues(config: MeetingKitConfig): Record<string, string> {
  const errors: string[] = [];
  const { mcp, windmill } = config;
  if (!/^[A-Za-z0-9-]+$/.test(mcp.apiKey.header)) errors.push("mcp.apiKey.header: must be an HTTP header name");
  if (RESERVED_ENV.test(mcp.apiKey.env)) errors.push(`mcp.apiKey.env: ${mcp.apiKey.env} is set by the runner script itself; pick another name`);

  const plain: [string, string, string][] = [
    ["folder", windmill.folder, "windmill.folder"],
    ["timezone", config.timezone, "timezone"],
    ["schedule_synthesis", windmill.schedules.synthesis, "windmill.schedules.synthesis"],
    ["schedule_workday_start", windmill.schedules.workdayStart, "windmill.schedules.workdayStart"],
    ["mount", windmill.mount, "windmill.mount"],
    ["claude_config_dir", windmill.claudeConfigDir, "windmill.claudeConfigDir"],
    ["api_key_header", mcp.apiKey.header, "mcp.apiKey.header"],
    ["api_key_env", mcp.apiKey.env, "mcp.apiKey.env"],
    ["api_key_variable", mcp.apiKey.variable, "mcp.apiKey.variable"],
  ];
  // Empty without a fallback: run.sh then reads no variable and sets nothing.
  plain.push(["fallback_base_url", windmill.modelFallback?.baseUrl ?? "", "windmill.modelFallback.baseUrl"]);
  plain.push(["fallback_variable", windmill.modelFallback?.variable ?? "", "windmill.modelFallback.variable"]);
  plain.push(["fallback_header", windmill.modelFallback?.header ?? "", "windmill.modelFallback.header"]);
  if (windmill.webhook) {
    plain.push(["webhook_route", windmill.webhook.route, "windmill.webhook.route"]);
    plain.push(["webhook_signature_header", windmill.webhook.signatureHeader, "windmill.webhook.signatureHeader"]);
  }
  for (const [, value, key] of plain) if (!PLAIN.test(value)) errors.push(`${key}: must not contain quotes, backslashes, $, backticks, braces or newlines`);
  if (errors.length) throw new ConfigError(`meeting-kit.yaml can't be rendered:\n  ${errors.join("\n  ")}`);

  return {
    ...Object.fromEntries(plain.map(([name, value]) => [name, value])),
    // `meetings` runs the calendar gate (run.sh), not an agent.
    agent_enum: agentEnum([...AGENTS, "meetings"]),
  };
}

/**
 * The runner script's agent dropdown, from config.ts AGENTS. The template holds `enum: ["{{agent_enum}}"]`, a
 * valid one-string list, so the value closes and reopens the quotes between names: `a", "b` renders `["a", "b"]`.
 */
export function agentEnum(names: readonly string[]): string {
  const bad = names.filter((n) => !/^[a-z][a-z0-9-]*$/.test(n));
  if (bad.length || names.length === 0) throw new TemplateError(`agent names must be [a-z][a-z0-9-]*: ${bad.join(", ") || "none"}`);
  return names.join('", "');
}

/** The rendered README's first line: which folder the kit rendered, and with which version. */
export function marker(folder: string, version: string): string {
  return `<!-- meeting-kit render: f/${folder}/ (meeting-kit ${version}). Generated; do not edit. -->`;
}

const MARKER = /^<!-- meeting-kit render: f\/([a-z0-9_]+)\/ \(meeting-kit [^)]*\)\. Generated; do not edit\. -->$/m;
/** A README rendered before the marker (meeting-kit v0.10 and earlier) said this; it counts as the marker. */
const LEGACY = /^This directory's `f\/([a-z0-9_]+)\/` and this README are generated by `meeting-kit render`/m;

/** The folder a rendered README's marker names, or null for a README the kit did not render. */
export function markedFolder(readme: string): string | null {
  return (MARKER.exec(readme) ?? LEGACY.exec(readme))?.[1] ?? null;
}

const withoutVersion = (text: string) => text.replace(/\(meeting-kit [^)]*\)\. Generated;/, "(meeting-kit). Generated;");

/** The rendered tree, by path under the repository's windmill/ directory. */
export function renderTree(config: MeetingKitConfig, kitWindmillDir: string = KIT_WINDMILL, version: string = kitVersion()): Files {
  const folder = config.windmill.folder;
  const spec = { replace: [[`f/${TEMPLATE_FOLDER}/`, `f/${folder}/`]] as [string, string][], values: templateValues(config) };
  const files = renderTemplates(join(kitWindmillDir, "f", TEMPLATE_FOLDER), spec, {
    include: (rel) => config.windmill.webhook !== undefined || !WEBHOOK_FILES.some((w) => (w.endsWith("/") ? rel.startsWith(w) : rel === w)),
    rename: (rel) => `f/${folder}/${rel}`,
  });
  files.set("README.md", `${marker(folder, version)}\n${fill(readFileSync(join(kitWindmillDir, README_TEMPLATE), "utf8"), spec, README_TEMPLATE)}`);
  return files;
}

export interface RenderDeps {
  cwd?: string;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  kitWindmillDir?: string;
  kitForgejoDir?: string;
  /** The kit version the marker names (default: CHANGELOG.md's newest). */
  version?: string;
}

const USAGE = "usage: meeting-kit render [--root DIR] [--check]";

/** The Forgejo half's plan: what it renders, what it owns, and an unmarked file in its way. */
function forgejoPlan(root: string, files: Files, path: string | null) {
  const marked = markedWorkflows(root);
  const unmarked = path !== null && existsSync(join(root, path)) && !marked.includes(path) ? path : null;
  const owned = [HELPER_DIR, ...marked, ...(path && !unmarked ? [path] : [])];
  return { owned, unmarked, files };
}

/** The CLI. Exit codes: 0 rendered (or no drift), 1 drift (--check), 2 bad arguments or config. */
export async function main(argv: string[], deps: RenderDeps = {}): Promise<number> {
  const out = deps.stdout ?? ((s) => console.log(s));
  const err = deps.stderr ?? ((s) => console.error(s));
  const args = argv[0] === "render" ? argv.slice(1) : [...argv];
  let root = deps.cwd ?? process.cwd();
  let check = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--check") check = true;
    else if (a === "--root" && args[i + 1]) root = resolve(root, args[++i]!);
    else if (a.startsWith("--root=")) root = resolve(root, a.slice("--root=".length));
    else {
      err(`unexpected argument ${a}\n${USAGE}`);
      return 2;
    }
  }

  let files: Files;
  let forgejoFiles: Files;
  let config: MeetingKitConfig;
  try {
    config = loadConfig(root);
    files = renderTree(config, deps.kitWindmillDir, deps.version);
    forgejoFiles = renderForgejo(config, deps.version ?? kitVersion(), deps.kitForgejoDir);
  } catch (e) {
    if (e instanceof ConfigError || e instanceof TemplateError) {
      err(e.message);
      return 2;
    }
    throw e;
  }
  const outDir = join(root, "windmill");
  const folder = config.windmill.folder;
  const readmePath = join(outDir, "README.md");
  const marked = existsSync(readmePath) ? markedFolder(readFileSync(readmePath, "utf8")) : null;
  const hasFiles = (f: string) => existsSync(join(outDir, "f", f)) && readdirSync(join(outDir, "f", f)).length > 0;
  // An existing folder the marker doesn't name may be someone else's: never write into it.
  const unmarked = hasFiles(folder) && marked !== folder;
  // The folder the marker names, when windmill.folder has moved: the kit's, and now stale.
  const renamed = marked !== null && marked !== folder && hasFiles(marked) ? marked : null;
  const owned = [`f/${folder}/`, "README.md", ...(renamed ? [`f/${renamed}/`] : [])];
  const fj = forgejoPlan(root, forgejoFiles, workflowPath(config));

  if (check) {
    // The marker's kit version is not drift: an upgrade that changes no template needs no render.
    const current = existsSync(readmePath) ? readFileSync(readmePath, "utf8") : undefined;
    const compare = new Map(files);
    if (current !== undefined && withoutVersion(current) === withoutVersion(files.get("README.md")!)) compare.set("README.md", current);
    const lines = drift(outDir, owned, compare).map((l) => l.replace(": ", ": windmill/"));
    if (unmarked) lines.push(`unmarked: windmill/f/${folder}/ (windmill/README.md does not say meeting-kit rendered it)`);
    if (renamed) lines.push(`renamed: windmill/f/${renamed}/ was rendered by meeting-kit, but windmill.folder is now ${folder}`);
    // The Forgejo workflow: its marker's kit version is not drift either.
    const fjCompare = new Map(fj.files);
    for (const [path, text] of fj.files) {
      const full = join(root, path);
      if (path.startsWith(".forgejo/workflows/") && existsSync(full)) {
        const now = readFileSync(full, "utf8");
        if (workflowWithoutVersion(now) === workflowWithoutVersion(text)) fjCompare.set(path, now);
      }
    }
    if (fj.unmarked) fjCompare.delete(fj.unmarked);
    lines.push(...drift(root, fj.owned, fjCompare));
    if (fj.unmarked) lines.push(`unmarked: ${fj.unmarked} (its first line does not say meeting-kit rendered it)`);
    if (lines.length === 0) return 0;
    err(`The rendered files differ from what meeting-kit.yaml and the kit render:\n  ${lines.join("\n  ")}\nRun \`meeting-kit render\` and commit the result.`);
    return 1;
  }
  if (unmarked) {
    err(
      `windmill/f/${folder}/ exists, and windmill/README.md does not say meeting-kit rendered it: render writes only a folder it owns.\n` +
        `Move f/${folder}/ away, or choose another windmill.folder, and run \`meeting-kit render\` again.`,
    );
    return 2;
  }
  if (fj.unmarked) {
    err(
      `${fj.unmarked} exists, and its first line does not say meeting-kit rendered it: render writes only a workflow it owns.\n` +
        `Remove it (git rm ${fj.unmarked}), or choose another forgejo.workflow, and run \`meeting-kit render\` again.`,
    );
    return 2;
  }
  const { written, removed } = writeTree(outDir, owned, files);
  out(`rendered ${written.length} files into windmill/ (f/${config.windmill.folder}/, README.md)`);
  for (const p of removed) out(`removed windmill/${p}`);
  const forgejo = writeTree(root, fj.owned, fj.files);
  if (forgejo.written.length) out(`rendered ${forgejo.written.length} files into .forgejo/ (${forgejo.written.join(", ")})`);
  for (const p of forgejo.removed) out(`removed ${p}`);
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
