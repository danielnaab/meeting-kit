// The Forgejo half of `meeting-kit render`: the workflow and its helper, rendered from examples/meeting-kit.yaml, and
// what render and --check do with the files around them. The workflow's shape is checked here; its job, the helper,
// in agents_sh.test.ts.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENTS, loadConfig, type MeetingKitConfig } from "../config/config.ts";
import { main } from "../windmill/render.ts";
import { isTranscript } from "../../windmill/f/meeting_kit/shared/push.ts";
import { forgejoValues, renderForgejo, workflowMarker } from "./render.ts";

const EXAMPLES = join(import.meta.dir, "../../examples");
const example = (): MeetingKitConfig => structuredClone(loadConfig(EXAMPLES));
const WORKFLOW = ".forgejo/workflows/meeting-agents.yaml";
const HELPER = ".forgejo/meeting-kit/agents.sh";

describe("the rendered workflow", () => {
  const files = renderForgejo(example(), "v9.9.9", undefined, 2026);
  const text = files.get(WORKFLOW)!;
  const wf = Bun.YAML.parse(text) as any;
  const on = wf.on ?? wf[true as any];
  const job = wf.jobs.agents;
  const step = (name: string) => job.steps.find((s: any) => s.name === name);

  test("is the workflow and its helper, nothing else; the marker first, no placeholder left", () => {
    expect([...files.keys()].sort()).toEqual([HELPER, WORKFLOW]);
    expect(text.split("\n")[0]).toBe(workflowMarker("v9.9.9"));
    for (const [path, t] of files) {
      expect(t, path).not.toMatch(/\{\{(?! *(github|inputs|secrets)\.)/);
      expect(t, path).not.toContain("${%");
    }
    expect(files.get(HELPER)).toBe(readFileSync(join(import.meta.dir, "../../forgejo/agents.sh"), "utf8"));
  });

  test("one schedule, the synthesis tick in UTC; the workday's weekdays and window, which each tick checks", () => {
    // Forgejo's schedule payload doesn't say which cron fired: one schedule, so it needn't.
    expect(on.schedule).toEqual([{ cron: "7,22,37,52 * * * *" }]);
    const env = step("Run the meeting agents").env;
    expect(env).toMatchObject({ MK_WORKDAY_DAYS: "1,2,3,4,5", MK_WORKDAY_START: "0600", MK_WORKDAY_UNTIL: "1200" });
    expect(JSON.stringify(wf)).not.toContain("event.schedule");
    expect(job.env).toMatchObject({ TZ: "America/New_York", MK_REPOSITORY: "${{ github.repository }}" });
  });

  test("a push to main that touches a dated transcript, and only that, runs synthesis", () => {
    expect(on.push.branches).toEqual(["main"]);
    const [glob] = on.push.paths;
    const g = new Bun.Glob(glob);
    for (const path of [
      "notebook/raw/meetings/2026-11/2026-11-30-standup.md",
      "notebook/raw/meetings/2026-11/2026-11-30-a-b.md",
      "notebook/raw/meetings/2026-11/notes.md",
      "notebook/raw/meetings/2026-11/2026-11-30-x/y.md",
      "notebook/records/meetings/2026-11/2026-11-30-standup.md",
      "notebook/records/daily/2026-11/2026-11-30.md",
      "notebook/wiki/people/someone.md",
    ]) expect(g.match(path), path).toBe(isTranscript(path));
  });

  test("a manual run picks an agent or the workday, a meeting, and dry_run on by default", () => {
    const inputs = on.workflow_dispatch.inputs;
    expect(inputs.agent.options).toEqual([...AGENTS, "workday-start"]);
    expect(inputs.dry_run).toMatchObject({ type: "boolean", default: true });
    expect(inputs.meeting).toMatchObject({ type: "string", default: "" });
  });

  test("one run at a time, on the configured runner", () => {
    expect(wf.concurrency).toEqual({ group: "meeting-agents", "cancel-in-progress": false });
    expect(job["runs-on"]).toBe("pot-run");
  });

  test("the checkout: main as it is now (the dispatched commit for a manual run), with the job token and submodules", () => {
    const s = step("Checkout");
    expect(s.env).toEqual({ EVENT: "${{ github.event_name }}", REPO_URL: "${{ github.server_url }}/${{ github.repository }}", SHA: "${{ github.sha }}", TOKEN: "${{ github.token }}" });
    expect(s.run).toContain('[ "$EVENT" = workflow_dispatch ] || ref=refs/heads/main');
    expect(s.run).toContain('fetch -q --no-tags origin "$ref"');
    expect(s.run).toContain("git checkout -q --force -B main FETCH_HEAD");
    expect(s.run).toContain("git submodule update -q --init");
  });

  test("the helper gets the event, the inputs, the deploy secrets and the config; secrets in that step alone", () => {
    const s = step("Run the meeting agents");
    expect(s.run).toBe("bash .forgejo/meeting-kit/agents.sh");
    expect(s.env).toMatchObject({
      EVENT: "${{ github.event_name }}",
      REF: "${{ github.ref }}",
      INPUT_AGENT: "${{ inputs.agent }}",
      INPUT_DRY_RUN: "${{ inputs.dry_run }}",
      DEPLOY_KEY: "${{ secrets.MEETING_DEPLOY_KEY }}",
      KNOWN_HOSTS: "${{ secrets.KNOWN_HOSTS }}",
      MK_TOOLS_FLAKE: "nix/agent-tools",
      MK_PUSH_REMOTE: "ssh://git@git.example.com:2222/alex/example-vault.git",
    });
    const secretSteps = job.steps.filter((x: any) => JSON.stringify(x).includes("secrets."));
    expect(secretSteps.map((x: any) => x.name)).toEqual(["Run the meeting agents"]);
    expect(job.env).toMatchObject({ MK_ALERT_COMMAND: "send-alert", MK_RUN_URL: "${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_number }}" });
  });

  test("a job that failed before its report still reaches the owner, once", () => {
    const s = step("Tell the owner the job failed");
    expect(s.if).toBe("failure() || cancelled()");
    expect(s.run).toContain('[ ! -e "$RUNNER_TEMP/meeting-kit-reported" ] || exit 0');
    expect(s.run).toContain('timeout 60 "$MK_ALERT_COMMAND" -s warning -l "workflow=$MK_WORKFLOW" -l "run=$MK_RUN"');
    expect(s.run).toContain("MeetingAgentFailed");
  });

  test("scheduled false: manual runs only, for a cutover", () => {
    const c = example();
    c.forgejo!.scheduled = false;
    const manual = Bun.YAML.parse(renderForgejo(c, "v1", undefined, 2026).get(WORKFLOW)!) as any;
    expect(Object.keys(manual.on ?? manual[true as any])).toEqual(["workflow_dispatch"]);
    expect(text).not.toContain("# scheduled:");
  });

  test("without an alert command the value is empty, and the failure step only logs", () => {
    const c = example();
    delete c.forgejo!.alertCommand;
    expect(forgejoValues(c, 2026).alert_command).toBe("");
  });
});

describe("what render refuses", () => {
  test("a schedule the workflow can't keep: one Forgejo can't fire, a tick with no one UTC form, a workday twice a day", () => {
    const c = example();
    c.forgejo!.schedules.synthesis = "0 0 6 1 * *";
    expect(() => forgejoValues(c, 2026)).toThrow(/forgejo\.schedules\.synthesis.*day of month/);
    c.forgejo!.schedules.synthesis = "0 0 6 * * *";
    expect(() => forgejoValues(c, 2026)).toThrow(/has no one UTC form in America\/New_York/);
    c.forgejo!.schedules.synthesis = "0 7/15 * * * *";
    c.forgejo!.schedules.workdayStart = "0 0 6,12 * * 1-5";
    expect(() => forgejoValues(c, 2026)).toThrow(/workdayStart.*one hour and one minute/);
  });
  test("a value that would break out of its string", () => {
    const c = example();
    c.forgejo!.push.remote = 'ssh://x"; rm';
    expect(() => forgejoValues(c, 2026)).toThrow(/forgejo\.push\.remote: must not contain quotes/);
  });
  test("no forgejo section: no files", () => {
    const c = example();
    delete c.forgejo;
    expect(renderForgejo(c, "v1").size).toBe(0);
  });
});

describe("meeting-kit render, with forgejo", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "render-forgejo-"));
    cpSync(join(EXAMPLES, "meeting-kit.yaml"), join(root, "meeting-kit.yaml"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  async function cli(args: string[], version = "v9.9.9") {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(args, { cwd: root, stdout: (s) => out.push(s), stderr: (s) => err.push(s), version });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }
  const config = (edit: (raw: any) => void) => {
    const raw = Bun.YAML.parse(readFileSync(join(root, "meeting-kit.yaml"), "utf8")) as any;
    edit(raw);
    writeFileSync(join(root, "meeting-kit.yaml"), JSON.stringify(raw));
  };

  test("writes the workflow and helper beside windmill/; --check is clean, and ignores the marker's version", async () => {
    const r = await cli([]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain(`rendered 2 files into .forgejo/`);
    expect(existsSync(join(root, WORKFLOW))).toBe(true);
    expect(existsSync(join(root, HELPER))).toBe(true);
    expect((await cli(["--check"], "v10.0.0")).code).toBe(0);
  });

  test("--check reports an edited workflow or helper, and other workflows are left alone", async () => {
    await cli([]);
    mkdirSync(join(root, ".forgejo/workflows"), { recursive: true });
    writeFileSync(join(root, ".forgejo/workflows/ci.yaml"), "name: ci\n");
    writeFileSync(join(root, HELPER), "edited\n");
    writeFileSync(join(root, WORKFLOW), readFileSync(join(root, WORKFLOW), "utf8").replace("pot-run", "other"));
    const c = await cli(["--check"]);
    expect(c.code).toBe(1);
    expect(c.err).toContain(`changed: ${HELPER}`);
    expect(c.err).toContain(`changed: ${WORKFLOW}`);
    expect(c.err).not.toContain("ci.yaml");
    expect((await cli([])).code).toBe(0);
    expect(readFileSync(join(root, ".forgejo/workflows/ci.yaml"), "utf8")).toBe("name: ci\n");
  });

  test("a hand-kept workflow of the same name is never written over", async () => {
    mkdirSync(join(root, ".forgejo/workflows"), { recursive: true });
    writeFileSync(join(root, WORKFLOW), "name: meeting-agents\n");
    const r = await cli([]);
    expect(r.code).toBe(2);
    expect(r.err).toContain(`git rm ${WORKFLOW}`);
    expect(readFileSync(join(root, WORKFLOW), "utf8")).toBe("name: meeting-agents\n");
    expect(existsSync(join(root, "windmill/README.md"))).toBe(false);
    expect((await cli(["--check"])).err).toContain(`unmarked: ${WORKFLOW}`);
  });

  test("a renamed workflow: the old one is stale, and render removes it", async () => {
    await cli([]);
    config((raw) => (raw.forgejo.workflow = "agents"));
    expect((await cli(["--check"])).err).toContain(`stale: ${WORKFLOW}`);
    const r = await cli([]);
    expect(r.out).toContain(`removed ${WORKFLOW}`);
    expect(existsSync(join(root, ".forgejo/workflows/agents.yaml"))).toBe(true);
  });

  test("forgejo removed from the config: the kit's files go", async () => {
    await cli([]);
    config((raw) => delete raw.forgejo);
    expect((await cli(["--check"])).code).toBe(1);
    const r = await cli([]);
    expect(r.code, r.err).toBe(0);
    expect(existsSync(join(root, WORKFLOW))).toBe(false);
    expect(existsSync(join(root, HELPER))).toBe(false);
  });
});
