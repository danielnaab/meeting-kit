import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type MeetingKitConfig } from "../config/config.ts";
import { KIT_WINDMILL, main, markedFolder, marker, renderTree, templateValues } from "./render.ts";

const EXAMPLES = join(import.meta.dir, "../../examples");
const example = (): MeetingKitConfig => structuredClone(loadConfig(EXAMPLES));

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "render-"));
  cpSync(join(EXAMPLES, "meeting-kit.yaml"), join(root, "meeting-kit.yaml"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function cli(args: string[], version = "v9.9.9") {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(args, { cwd: root, stdout: (s) => out.push(s), stderr: (s) => err.push(s), version });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("renderTree", () => {
  test("renders the kit's folder into the configured one, with a README beside it", () => {
    const files = renderTree(example());
    const paths = [...files.keys()];
    expect(paths).toContain("README.md");
    expect(paths).toContain("f/example_vault/agent/run.sh");
    expect(paths.filter((p) => p !== "README.md").every((p) => p.startsWith("f/example_vault/"))).toBe(true);
  });

  test("no kit folder name and no placeholder survive, in paths or contents", () => {
    for (const [path, text] of renderTree(example())) {
      expect(path).not.toContain("meeting_kit");
      expect(text, path).not.toContain("f/meeting_kit/");
      expect(text, path).not.toContain("{{");
    }
  });

  test("imports and flow paths name the configured folder", () => {
    const files = renderTree(example());
    expect(files.get("f/example_vault/meeting_synthesis/tick.flow/flow.yaml")).toContain("path: f/example_vault/agent/run");
    expect(files.get("f/example_vault/meeting_synthesis/tick.flow/notify.inline_script.ts")).toContain('"f/example_vault/meeting_synthesis/tick"');
    expect(files.get("f/example_vault/agent/run.sh")).toContain("variables/get_value/f/example_vault/$1");
  });

  test("fills the values from the config", () => {
    const c = example();
    const files = renderTree(c);
    const schedule = Bun.YAML.parse(files.get("f/example_vault/workday_start.schedule.yaml")!) as any;
    expect(schedule.schedule).toBe(c.windmill.schedules.workdayStart);
    expect(schedule.timezone).toBe(c.timezone);
    expect(schedule.args).toEqual({ dry_run: "false" });
    const run = files.get("f/example_vault/agent/run.sh")!;
    expect(run).toContain(`mount="${c.windmill.mount}"`);
    expect(run).toContain(`$HOME/${c.windmill.claudeConfigDir}"`);
  });

  test("what the runner reads at run time is not rendered: the calendar, the MCP servers, the time zone outside the schedules", () => {
    const c = example();
    const text = [...renderTree(c).values()].join("\n");
    expect(text).not.toContain(c.calendar.id);
    expect(text).not.toContain(c.calendar.tool);
    for (const s of Object.values(c.mcp.servers)) expect(text).not.toContain(s.url);
    expect(Object.keys(templateValues(c))).not.toContain("mcp_servers_json");
    const lines = text.split("\n").filter((l) => l.includes(c.timezone));
    expect(lines.every((l) => /^timezone: /.test(l) || /TZ|time zone|`/.test(l))).toBe(true);
  });

  test("a config change the runner reads at run time needs no render", async () => {
    const c = example();
    const before = renderTree(c);
    c.calendar.id = "work/other@example.com";
    c.mcp.servers.calendar!.url = "https://other.example.com/mcp";
    expect(renderTree(c)).toEqual(before);
  });

  test("the webhook's files are rendered only when the webhook is configured", () => {
    const on = [...renderTree(example()).keys()];
    const webhook = [
      "f/example_vault/meeting_synthesis/on_push.flow/flow.yaml",
      "f/example_vault/meeting_synthesis/on_push.flow/filter.inline_script.ts",
      "f/example_vault/meeting_synthesis/on_push.http_trigger.yaml",
      "f/example_vault/meeting_synthesis/webhook_auth.resource.yaml",
      "f/example_vault/shared/push.ts",
    ];
    for (const p of webhook) expect(on, p).toContain(p);
    const c = example();
    delete c.windmill.webhook;
    const off = [...renderTree(c).keys()];
    expect(off.filter((p) => /on_push|webhook|push\./.test(p))).toEqual([]);
    expect(off.length).toBeLessThan(on.length);
  });

  test("the trigger and its signature check come from the config", () => {
    const files = renderTree(example());
    const trigger = Bun.YAML.parse(files.get("f/example_vault/meeting_synthesis/on_push.http_trigger.yaml")!) as any;
    expect(trigger).toMatchObject({
      script_path: "f/example_vault/meeting_synthesis/on_push", is_flow: true, route_path: "example-vault/meeting-push",
      http_method: "post", is_async: true, request_type: "async", authentication_method: "signature",
      authentication_resource_path: "f/example_vault/meeting_synthesis/webhook_auth", wrap_body: true,
      workspaced_route: false, raw_string: false,
    });
    const auth = Bun.YAML.parse(files.get("f/example_vault/meeting_synthesis/webhook_auth.resource.yaml")!) as any;
    expect(auth.resource_type).toBe("signature_auth");
    expect(auth.value).toEqual({
      signature_provider: "Custom", secret_key: "$var:f/example_vault/webhook_secret",
      authentication_config: { signature_header_name: "X-Forgejo-Signature", algorithm: "sha256", encoding: "hex", signature_prefix: "" },
    });
  });

  test("a value that would break out of its quotes is refused", () => {
    const c = example();
    c.windmill.mount = '/opt/x"; rm -rf /';
    expect(() => renderTree(c)).toThrow(/windmill\.mount/);
  });

  test("an env name the runner script owns is refused", () => {
    for (const env of ["PATH", "HOME", "WM_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "MEETING_KIT_REMOTE", "GIT_SSH_COMMAND"]) {
      const c = example();
      c.mcp.apiKey.env = env;
      expect(() => renderTree(c), env).toThrow(/mcp\.apiKey\.env/);
    }
  });

  test("an unknown placeholder in a template throws", () => {
    const kit = mkdtempSync(join(tmpdir(), "kit-"));
    try {
      cpSync(KIT_WINDMILL, kit, { recursive: true });
      writeFileSync(join(kit, "f/meeting_kit/shared/bad.ts"), 'export const x = "{{no_such_value}}";\n');
      expect(() => renderTree(example(), kit)).toThrow(/shared\/bad\.ts: unknown placeholder\(s\) \{\{no_such_value\}\}/);
    } finally {
      rmSync(kit, { recursive: true, force: true });
    }
  });
});

describe("meeting-kit render", () => {
  test("writes the tree into <root>/windmill, then --check finds no drift", async () => {
    const r = await cli(["--root", root]);
    expect(r.code, r.err).toBe(0);
    expect(existsSync(join(root, "windmill/f/example_vault/agent/run.sh"))).toBe(true);
    expect(readFileSync(join(root, "windmill/README.md"), "utf8")).toContain("Generated by `meeting-kit render`");
    const c = await cli(["render", "--check"]);
    expect(c.code, c.err + c.out).toBe(0);
  });

  test("removes stale files from the folder, and leaves the rest of windmill/ alone", async () => {
    await cli([]);
    mkdirSync(join(root, "windmill/f/example_vault/old"), { recursive: true });
    writeFileSync(join(root, "windmill/f/example_vault/old/gone.ts"), "x");
    mkdirSync(join(root, "windmill/f/other"), { recursive: true });
    writeFileSync(join(root, "windmill/f/other/keep.ts"), "y");
    writeFileSync(join(root, "windmill/wmill-lock.yaml"), "z");
    const r = await cli([]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("removed windmill/f/example_vault/old/gone.ts");
    expect(existsSync(join(root, "windmill/f/example_vault/old"))).toBe(false);
    expect(readFileSync(join(root, "windmill/f/other/keep.ts"), "utf8")).toBe("y");
    expect(readFileSync(join(root, "windmill/wmill-lock.yaml"), "utf8")).toBe("z");
  });

  test("--check exits 1 and lists the drift", async () => {
    await cli([]);
    writeFileSync(join(root, "windmill/f/example_vault/agent/run.sh"), "edited\n");
    writeFileSync(join(root, "windmill/f/example_vault/extra.ts"), "x");
    rmSync(join(root, "windmill/README.md"));
    const r = await cli(["--check"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("changed: windmill/f/example_vault/agent/run.sh");
    expect(r.err).toContain("missing: windmill/README.md");
    expect(r.err).toContain("stale: windmill/f/example_vault/extra.ts");
    expect(r.err).toContain("meeting-kit render");
  });

  test("a config change shows up as drift", async () => {
    await cli([]);
    const path = join(root, "meeting-kit.yaml");
    writeFileSync(path, readFileSync(path, "utf8").replace("America/New_York", "Europe/Berlin"));
    const r = await cli(["--check"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("changed: windmill/f/example_vault/workday_start.schedule.yaml");
  });

  test("the README's first line is the marker: the folder and the kit version", async () => {
    await cli([]);
    const first = readFileSync(join(root, "windmill/README.md"), "utf8").split("\n")[0]!;
    expect(first).toBe(marker("example_vault", "v9.9.9"));
    expect(markedFolder(first)).toBe("example_vault");
  });

  test("a new kit version alone is not drift: an upgrade that changes no template needs no render", async () => {
    await cli([]);
    expect((await cli(["--check"], "v9.9.10")).code).toBe(0);
  });

  test("render refuses an existing folder the marker doesn't name, and --check flags it", async () => {
    mkdirSync(join(root, "windmill/f/example_vault"), { recursive: true });
    writeFileSync(join(root, "windmill/f/example_vault/theirs.ts"), "x");
    const r = await cli([]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("does not say meeting-kit rendered it");
    expect(readFileSync(join(root, "windmill/f/example_vault/theirs.ts"), "utf8")).toBe("x");
    expect(existsSync(join(root, "windmill/README.md"))).toBe(false);
    expect((await cli(["--check"])).err).toContain("unmarked: windmill/f/example_vault/");
  });

  test("a README rendered before the marker counts as one, so an upgrade renders over its folder", async () => {
    await cli([]);
    const readme = join(root, "windmill/README.md");
    // The first lines of a README meeting-kit v0.10 rendered.
    writeFileSync(readme, "# Windmill\n\nThis directory's `f/example_vault/` and this README are generated by `meeting-kit render` from the kit's templates and\n");
    expect(markedFolder(readFileSync(readme, "utf8"))).toBe("example_vault");
    const r = await cli([]);
    expect(r.code, r.err).toBe(0);
    expect(readFileSync(readme, "utf8").split("\n")[0]).toBe(marker("example_vault", "v9.9.9"));
  });

  test("a renamed windmill.folder: --check flags the old folder, and render removes it", async () => {
    await cli([]);
    const path = join(root, "meeting-kit.yaml");
    writeFileSync(path, readFileSync(path, "utf8").replace("folder: example_vault", "folder: new_vault"));
    const c = await cli(["--check"]);
    expect(c.code).toBe(1);
    expect(c.err).toContain("renamed: windmill/f/example_vault/ was rendered by meeting-kit, but windmill.folder is now new_vault");
    const r = await cli([]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("removed windmill/f/example_vault/agent/run.sh");
    expect(existsSync(join(root, "windmill/f/example_vault/agent/run.sh"))).toBe(false);
    expect(existsSync(join(root, "windmill/f/new_vault/agent/run.sh"))).toBe(true);
    expect((await cli(["--check"])).code).toBe(0);
  });

  test("a bad config or argument exits 2 and says why", async () => {
    expect((await cli(["--bogus"])).code).toBe(2);
    rmSync(join(root, "meeting-kit.yaml"));
    const r = await cli([]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("meeting-kit.yaml is missing");
  });
});
