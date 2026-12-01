import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentDefinition, FinishContext } from "../agents/types.ts";
import type { ModelRequest, ModelResult, ModelRunner } from "./claude.ts";
import type { RunOptions } from "./cli.ts";
import { DEFAULT_CHECKS, DEFAULT_INDEXES, defaultChecks, type RunSummary, runAgent } from "./runner.ts";
import { meetingKitSettings } from "./settings.ts";
import { configYaml, pushConcurrent, remoteFile, remoteLog, seedRemote, sh, tempDir, writeFile } from "./testkit.ts";

/** Any agent the config enables; the definition itself is the fixture's. */
const AGENT = "meeting-synthesis";
const DAILY = "notebook/records/daily/2026-11/2026-11-06.md";
/** The runner's own checkout: instructions and schemas come from here, with the agent code, not from the clone. */
function codeCheckout(): string {
  const root = tempDir();
  writeFile(root, "agents/fixture.md", "# Fixture instructions\n");
  writeFile(root, "agents/fixture.schema.json", '{"type":"object"}\n');
  return root;
}
const SEED = {
  "meeting-kit.yaml": configYaml(),
  "README.md": "Fixture repository\n",
  ".gitignore": ".local/\n",
  [DAILY]: "# 2026-11-06\n\n## Work\n",
};

function fixtureAgent(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    name: AGENT,
    instructions: "agents/fixture.md",
    model: "sonnet",
    tools: ["Read", "Write"],
    mcpServers: [],
    writes: { create: ["notebook/out/*.md"], modify: ["notebook/records/daily/*/*.md"] },
    prepare: ({ today }) => ({ prompt: `Write the notes for ${today}.` }),
    finish: ({ root, created }: FinishContext) => {
      const daily = join(root, DAILY);
      writeFileSync(daily, readFileSync(daily, "utf8") + created.map((c) => `- ${c}\n`).join(""));
    },
    ...overrides,
  };
}

/** A model that writes the given files into the clone; `during` runs while it "thinks". */
function fakeModel(files: Record<string, string>, result: Partial<ModelResult> = {}, during?: () => void) {
  const requests: ModelRequest[] = [];
  const model: ModelRunner = {
    async run(request) {
      requests.push(request);
      for (const [path, content] of Object.entries(files)) writeFile(request.cwd, path, content);
      during?.();
      return { ok: true, cost: 0.25, turns: 4, ...result };
    },
  };
  return { model, requests };
}

interface Harness {
  remote: string;
  summary: RunSummary;
  notified: RunSummary[];
  logs: string[];
  printed: string[];
}

async function run(
  agent: AgentDefinition,
  model: ModelRunner,
  opts: Partial<RunOptions> & { indexes?: string[][]; checks?: string[][]; remote?: string; codeRoot?: string; fallback?: ModelRunner; now?: () => Date } = {},
): Promise<Harness> {
  const remote = opts.remote ?? seedRemote(SEED);
  const notified: RunSummary[] = [];
  const logs: string[] = [];
  const printed: string[] = [];
  const summary = await runAgent(
    {
      agent: agent.name,
      dryRun: false,
      keep: false,
      today: "2026-11-06",
      ...opts,
      remote,
    },
    {
      agents: { [agent.name]: agent },
      codeRoot: opts.codeRoot ?? codeCheckout(),
      model,
      fallback: opts.fallback,
      notifier: { notify: (s) => void notified.push(s) },
      indexes: opts.indexes ?? [],
      checks: opts.checks ?? [["true"]],
      log: (line) => void logs.push(line),
      print: (text) => void printed.push(text),
      settings: meetingKitSettings({ now: opts.now }),
    },
  );
  return { remote, summary, notified, logs, printed };
}

const commits = (remote: string) => remoteLog(remote).length;

/**
 * A check like notebook-kit's check-kb, argument parsing included (a stub that took anything once hid a bug): a
 * Markdown file holding BROKEN, tracked or not, is a finding. `--findings` prints only the findings, one per line;
 * without it, a summary follows them; any other argument is a usage error (exit 2), as argparse makes it.
 */
function stubCheck(): string {
  const path = join(tempDir("stub-"), "check-kb");
  writeFileSync(
    path,
    `#!/bin/sh
findings=0
case "$#:\${1:-}" in
  0:) ;;
  1:--findings) findings=1 ;;
  *) echo "usage: check-kb [--findings]" >&2; echo "check-kb: error: unrecognized arguments: $*" >&2; exit 2 ;;
esac
list=$(git ls-files -co --exclude-standard -- '*.md' | sort | while read -r f; do if grep -q BROKEN "$f"; then echo "$f: broken link"; fi; done)
if [ -z "$list" ]; then
  [ "$findings" = 1 ] || echo "check-kb: no problems"
  exit 0
fi
printf '%s\\n' "$list"
[ "$findings" = 1 ] || echo "check-kb: $(printf '%s\\n' "$list" | wc -l) problem(s)"
exit 1
`,
  );
  chmodSync(path, 0o755);
  return path;
}

describe("nothing to do", () => {
  test("prepare null: no model call, no push", async () => {
    const { model, requests } = fakeModel({});
    const h = await run(fixtureAgent({ prepare: () => null }), model);
    expect(h.summary).toEqual({ agent: AGENT, status: "nothing-to-do", created: [], cost: null, output: null });
    expect(requests).toHaveLength(0);
    expect(commits(h.remote)).toBe(1);
    expect(h.logs).toContain("nothing to do");
    expect(h.notified).toHaveLength(0);
  });
});

describe("a successful run", () => {
  test("model creates, finish appends, checks pass, commit and push", async () => {
    const marker = join(tempDir(), "checks.log");
    const { model, requests } = fakeModel({ "notebook/out/2026-11-06-sync.md": "# Sync\n" }, {}, () => void writeFileSync(marker, readFileSync(marker, "utf8") + "model\n"));
    const h = await run(fixtureAgent(), model, {
      indexes: [["sh", "-c", `echo index $(pwd) >> ${marker}`]],
      checks: [["sh", "-c", `echo check >> ${marker}`]],
    });
    expect(h.summary).toEqual({
      agent: AGENT,
      status: "pushed",
      created: ["notebook/out/2026-11-06-sync.md"],
      cost: 0.25,
      output: null,
      preexisting: { sh: 0 },
    });
    expect(remoteFile(h.remote, "notebook/out/2026-11-06-sync.md")).toBe("# Sync\n");
    expect(remoteFile(h.remote, DAILY)).toBe("# 2026-11-06\n\n## Work\n- notebook/out/2026-11-06-sync.md\n");
    expect(remoteLog(h.remote, "%an <%ae>|%s")[0]).toBe("Test Agents <agents@example.invalid>|meeting-synthesis: create 1 file");
    expect(remoteLog(h.remote, "%b").join("\n")).toContain("Created:\n- notebook/out/2026-11-06-sync.md");

    // The index and the checks ran in the clone, in order, before the model (the baseline) and after finish; the
    // clone is gone afterwards.
    const clone = requests[0]!.cwd;
    expect(readFileSync(marker, "utf8")).toBe(`index ${clone}\ncheck\nmodel\nindex ${clone}\ncheck\n`);
    expect(existsSync(clone)).toBe(false);
    expect(h.logs.some((l) => /turns=4 cost_usd=0.25/.test(l))).toBe(true);
  });

  test("finish notices go into the summary and the log", async () => {
    const { model } = fakeModel({ "notebook/out/skip.md": "skip\n" });
    const h = await run(fixtureAgent({ finish: () => ({ notices: ["Not synthesized: notebook/out/skip.md"] }) }), model);
    expect(h.summary.status).toBe("pushed");
    expect(h.summary.notices).toEqual(["Not synthesized: notebook/out/skip.md"]);
    expect(h.logs).toContain("notice: Not synthesized: notebook/out/skip.md");
    expect(h.notified).toHaveLength(0);
  });

  test("a check's ignored cache files are not changes", async () => {
    const { model } = fakeModel({ "notebook/out/ok.md": "ok\n" });
    const h = await run(fixtureAgent(), model, { checks: [["sh", "-c", "mkdir -p .local && echo c > .local/cache"]] });
    expect(h.summary.status).toBe("pushed");
    expect(remoteFile(h.remote, ".local/cache")).toBeNull();
  });

  test("the model gets the prompt, instructions, schema, and only its MCP servers", async () => {
    const mcpDir = tempDir();
    const mcpConfigPath = join(mcpDir, "mcp.json");
    writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: { calendar: { url: "c" }, finance: { url: "f" } } }));
    let mcpSeen: unknown;
    let mcpPath = "";
    const model: ModelRunner = {
      async run(request) {
        mcpPath = request.args[request.args.indexOf("--mcp-config") + 1]!;
        mcpSeen = JSON.parse(readFileSync(mcpPath, "utf8"));
        return { ok: true, output: { brief: ["e1"] }, cost: 0.1, turns: 1 };
      },
    };
    let finishOutput: unknown;
    const agent = fixtureAgent({
      mcpServers: ["calendar"],
      schema: "agents/fixture.schema.json",
      prepare: ({ input }) => ({ prompt: `Events: ${JSON.stringify(input)}` }),
      finish: ({ output }) => {
        finishOutput = output;
      },
    });
    const h = await run(agent, model, { mcpConfigPath, input: [{ id: "e1" }] });
    expect(h.summary).toEqual({ agent: AGENT, status: "no-changes", created: [], cost: 0.1, output: { brief: ["e1"] }, preexisting: { true: 0 } });
    expect(finishOutput).toEqual({ brief: ["e1"] });
    expect(mcpSeen).toEqual({ mcpServers: { calendar: { url: "c" } } });
    expect(existsSync(mcpPath)).toBe(false);
    expect(commits(h.remote)).toBe(1);
  });

  test("the agent's MCP tools are the ones meeting-kit.yaml grants", async () => {
    let args: string[] = [];
    const model: ModelRunner = {
      async run(request) {
        args = request.args;
        return { ok: true, cost: 0.1, turns: 1 };
      },
    };
    const servers = '{ calendar: { url: "https://c.example", tools: all }, records: { url: "https://r.example", tools: [Records__search_records] }, finance: { url: "https://f.example", tools: all } }';
    const remote = seedRemote({ ...SEED, "meeting-kit.yaml": configYaml({ servers }) });
    const h = await run(fixtureAgent({ tools: ["Read"], mcpServers: ["calendar", "records", "contacts"], finish: undefined }), model, { remote });
    expect(h.summary.status).toBe("no-changes");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("Read,mcp__calendar,mcp__records__Records__search_records");
  });

  test("an MCP server the agent lists but the MCP config lacks is simply absent", async () => {
    const mcpConfigPath = join(tempDir(), "mcp.json");
    writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: { calendar: { url: "c" } } }));
    let mcpSeen: unknown;
    const model: ModelRunner = {
      async run(request) {
        mcpSeen = JSON.parse(readFileSync(request.args[request.args.indexOf("--mcp-config") + 1]!, "utf8"));
        return { ok: true, cost: 0.1, turns: 1 };
      },
    };
    const h = await run(fixtureAgent({ mcpServers: ["calendar", "records"], finish: undefined }), model, { mcpConfigPath });
    expect(h.summary.status).toBe("no-changes");
    expect(mcpSeen).toEqual({ mcpServers: { calendar: { url: "c" } } });
  });

  test("without an MCP config file, the servers come from meeting-kit.yaml, the key header by reference", async () => {
    let mcpSeen: unknown;
    const model: ModelRunner = {
      async run(request) {
        mcpSeen = JSON.parse(readFileSync(request.args[request.args.indexOf("--mcp-config") + 1]!, "utf8"));
        return { ok: true, cost: 0.1, turns: 1 };
      },
    };
    const h = await run(fixtureAgent({ mcpServers: ["calendar"], finish: undefined }), model);
    expect(h.summary.status).toBe("no-changes");
    expect(mcpSeen).toEqual({
      mcpServers: { calendar: { type: "http", url: "https://mcp.example.com/calendar", headers: { "X-API-Key": "${MCP_API_KEY}" } } },
    });
  });

  test("without --today, today is the owner's, in meeting-kit.yaml's timezone", async () => {
    let today = "";
    const agent = fixtureAgent({
      finish: undefined,
      prepare: (ctx) => {
        today = ctx.today;
        return null;
      },
    });
    // 2026-11-10 05:00 UTC is still the evening of 2026-11-09 in Denver (the testkit's timezone).
    await run(agent, fakeModel({}).model, { today: undefined, now: () => new Date("2026-11-10T05:00:00Z") });
    expect(today).toBe("2026-11-09");
  });

  test("an agent that lists a server the config lacks runs without it", async () => {
    let mcpSeen: unknown;
    const model: ModelRunner = {
      async run(request) {
        mcpSeen = JSON.parse(readFileSync(request.args[request.args.indexOf("--mcp-config") + 1]!, "utf8"));
        return { ok: true, cost: 0.1, turns: 1 };
      },
    };
    const h = await run(fixtureAgent({ mcpServers: ["records"], finish: undefined }), model);
    expect(h.summary.status).toBe("no-changes");
    expect(mcpSeen).toEqual({ mcpServers: {} });
  });

  test("instructions: the kit's template rendered with the config, then the repository's appendix", async () => {
    const code = codeCheckout();
    writeFile(code, "agents/fixture.md", "# Fixture\n\nFor {{owner.name}} ({{owner.short}}) at {{organization}}, {{timezone}}, {{calendar.id}}.\n");
    const remote = seedRemote({
      ...SEED,
      "meeting-kit.yaml": configYaml({ instructions: { [AGENT]: "docs/agents/synthesis.md" } }),
      "docs/agents/synthesis.md": "### Names\n\n- \"Sammy\" is Sam Rivera.\n",
    });
    const { model, requests } = fakeModel({});
    await run(fixtureAgent({ finish: undefined }), model, { codeRoot: code, remote });
    const instructions = requests[0]!.args[requests[0]!.args.indexOf("--append-system-prompt") + 1]!;
    expect(instructions).toStartWith("# Fixture\n\nFor Sam Rivera (Sam) at Example Co, America/Denver, work/sam@example.com.\n\n## Local rules\n");
    expect(instructions).toContain("`docs/agents/synthesis.md`");
    expect(instructions).toEndWith("### Names\n\n- \"Sammy\" is Sam Rivera.\n");
  });

  test("the claude args carry the prompt, instructions content, and schema content", async () => {
    const { model, requests } = fakeModel({});
    await run(fixtureAgent({ schema: "agents/fixture.schema.json", finish: undefined }), model);
    const args = requests[0]!.args;
    expect(args.slice(0, 5)).toEqual([
      "-p",
      "Write the notes for 2026-11-06.",
      "--restricted",
      "--append-system-prompt",
      "# Fixture instructions\n",
    ]);
    expect(args[args.indexOf("--json-schema") + 1]).toBe('{"type":"object"}\n');
    expect(args[args.indexOf("--model") + 1]).toBe("sonnet");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("Read,Write");
    // The MCP config lives outside the clone, where the model's file tools cannot reach it.
    expect(args[args.indexOf("--mcp-config") + 1]!.startsWith(requests[0]!.cwd)).toBe(false);
  });
});

describe("failures push nothing and notify", () => {
  test("instructions missing from the runner's checkout", async () => {
    const { model, requests } = fakeModel({});
    const h = await run(fixtureAgent(), model, { codeRoot: tempDir() });
    expect(h.summary.status).toBe("failed");
    expect(h.summary.error).toMatch(/instructions file agents\/fixture\.md is missing from the runner's checkout/);
    expect(requests).toHaveLength(0);
  });

  test("the model modifies a tracked file", async () => {
    const { model } = fakeModel({ "notebook/out/ok.md": "ok\n", "README.md": "defaced\n" });
    const h = await run(fixtureAgent(), model);
    expect(h.summary.status).toBe("failed");
    expect(h.summary.error).toMatch(/README\.md \(modified by the model\)/);
    expect(h.notified).toEqual([h.summary]);
    expect(commits(h.remote)).toBe(1);
  });

  test("the model creates outside writes.create", async () => {
    const { model } = fakeModel({ "notebook/tasks/x.md": "x\n" });
    const h = await run(fixtureAgent(), model);
    expect(h.summary.error).toMatch(/notebook\/tasks\/x\.md \(created outside writes\.create\)/);
    expect(commits(h.remote)).toBe(1);
  });

  test("the model writes an ignored file", async () => {
    const { model } = fakeModel({ "notebook/out/ok.md": "ok\n", ".local/loot.txt": "x\n" });
    const h = await run(fixtureAgent(), model);
    expect(h.summary.error).toMatch(/\.local\/loot\.txt \(created outside writes\.create\)/);
  });

  test("finish modifies outside writes.modify", async () => {
    const { model } = fakeModel({ "notebook/out/ok.md": "ok\n" });
    const agent = fixtureAgent({ finish: ({ root }) => writeFileSync(join(root, "README.md"), "x\n") });
    const h = await run(agent, model);
    expect(h.summary.error).toMatch(/README\.md \(modified outside writes\.modify\)/);
    expect(commits(h.remote)).toBe(1);
  });

  test("finish throws", async () => {
    const { model } = fakeModel({ "notebook/out/ok.md": "ok\n" });
    const agent = fixtureAgent({
      finish: () => {
        throw new Error("daily note template missing");
      },
    });
    const h = await run(agent, model);
    expect(h.summary.error).toMatch(/daily note template missing/);
  });

  test("a check finds something the branch didn't have", async () => {
    const { model } = fakeModel({ "notebook/out/ok.md": "ok BROKEN\n" });
    const h = await run(fixtureAgent(), model, { checks: [["true"], [stubCheck(), "--findings"]] });
    expect(h.summary.status).toBe("failed");
    expect(h.summary.created).toEqual(["notebook/out/ok.md"]);
    expect(h.summary.error).toMatch(/1 new finding.*\nnotebook\/out\/ok\.md: broken link$/s);
    expect(commits(h.remote)).toBe(1);
  });

  test("the index fails after finish", async () => {
    const { model } = fakeModel({ "notebook/out/ok.md": "ok\n" });
    const h = await run(fixtureAgent(), model, { indexes: [["sh", "-c", "test ! -e notebook/out/ok.md || { echo bad title >&2; exit 1; }"]] });
    expect(h.summary.status).toBe("failed");
    expect(h.summary.error).toMatch(/exit 1.*bad title/s);
    expect(commits(h.remote)).toBe(1);
  });

  test("a check writes outside the scope", async () => {
    const { model } = fakeModel({ "notebook/out/ok.md": "ok\n" });
    const h = await run(fixtureAgent(), model, { checks: [["sh", "-c", "echo x > stray.txt"]] });
    expect(h.summary.error).toMatch(/stray\.txt/);
  });

  test("the model reports an error", async () => {
    const { model } = fakeModel({ "notebook/out/ok.md": "ok\n" }, { ok: false, error: "claude reported is_error" });
    const h = await run(fixtureAgent(), model);
    expect(h.summary).toMatchObject({ status: "failed", cost: 0.25, error: expect.stringMatching(/is_error/) });
    expect(commits(h.remote)).toBe(1);
  });

  test("a usage limit with a fallback: the clone is reset and the fallback's run is pushed", async () => {
    let leftover = false;
    const { model, requests } = fakeModel(
      { "notebook/out/partial.md": "half\n", "README.md": "scribbled\n" },
      { ok: false, limited: true, error: "claude reported is_error: You've hit your weekly limit" },
    );
    const fallback: ModelRunner = {
      async run(request) {
        leftover = existsSync(join(request.cwd, "notebook/out/partial.md")) || readFileSync(join(request.cwd, "README.md"), "utf8") !== "Fixture repository\n";
        writeFile(request.cwd, "notebook/out/ok.md", "ok\n");
        return { ok: true, cost: 0.5, turns: 2 };
      },
    };
    const h = await run(fixtureAgent(), model, { fallback });
    expect(requests).toHaveLength(1);
    expect(leftover).toBe(false);
    expect(h.summary).toMatchObject({ status: "pushed", fallback: "usage-limit", cost: 0.5, created: ["notebook/out/ok.md"] });
    expect(remoteFile(h.remote, "notebook/out/ok.md")).toBe("ok\n");
    expect(h.logs.some((l) => /usage limit reached.*fallback/.test(l))).toBe(true);
  });

  test("a usage limit without a fallback fails the run", async () => {
    const { model } = fakeModel({}, { ok: false, limited: true, error: "claude reported is_error: You've hit your limit" });
    const h = await run(fixtureAgent(), model);
    expect(h.summary).toMatchObject({ status: "failed", error: expect.stringMatching(/hit your limit/) });
    expect(h.summary.fallback).toBeUndefined();
  });

  test("any other model failure never goes to the fallback", async () => {
    const { model } = fakeModel({}, { ok: false, error: "claude reported is_error: something else" });
    const { model: fallback, requests } = fakeModel({ "notebook/out/ok.md": "ok\n" });
    const h = await run(fixtureAgent(), model, { fallback });
    expect(requests).toHaveLength(0);
    expect(h.summary).toMatchObject({ status: "failed" });
  });

  test("the fallback's own failure fails the run", async () => {
    const { model } = fakeModel({}, { ok: false, limited: true, error: "usage limit reached" });
    const { model: fallback } = fakeModel({}, { ok: false, error: "gateway said 401" });
    const h = await run(fixtureAgent(), model, { fallback });
    expect(h.summary).toMatchObject({ status: "failed", fallback: "usage-limit", error: expect.stringMatching(/401/) });
    expect(commits(h.remote)).toBe(1);
  });

  test("no meeting-kit.yaml in the repository", async () => {
    const { model, requests } = fakeModel({});
    const { "meeting-kit.yaml": _, ...withoutConfig } = SEED;
    const h = await run(fixtureAgent(), model, { remote: seedRemote(withoutConfig) });
    expect(h.summary.status).toBe("failed");
    expect(h.summary.error).toMatch(/meeting-kit\.yaml is missing/);
    expect(requests).toHaveLength(0);
    expect(h.notified).toHaveLength(1);
  });

  test("an invalid meeting-kit.yaml", async () => {
    const { model, requests } = fakeModel({});
    const h = await run(fixtureAgent(), model, { remote: seedRemote({ ...SEED, "meeting-kit.yaml": "version: 2\n" }) });
    expect(h.summary.error).toMatch(/invalid meeting-kit\.yaml/);
    expect(requests).toHaveLength(0);
  });

  test("an agent the repository's config does not enable", async () => {
    const { model, requests } = fakeModel({});
    const remote = seedRemote({ ...SEED, "meeting-kit.yaml": configYaml({ agents: ["meeting-triage"] }) });
    const h = await run(fixtureAgent(), model, { remote });
    expect(h.summary.error).toMatch(/meeting-synthesis is not enabled in meeting-kit\.yaml \(agents: meeting-triage\)/);
    expect(requests).toHaveLength(0);
  });

  test("an appendix the config names is missing from the repository", async () => {
    const { model, requests } = fakeModel({});
    const remote = seedRemote({ ...SEED, "meeting-kit.yaml": configYaml({ instructions: { [AGENT]: "docs/agents/missing.md" } }) });
    const h = await run(fixtureAgent(), model, { remote });
    expect(h.summary.error).toMatch(/docs\/agents\/missing\.md.*missing from the repository/);
    expect(requests).toHaveLength(0);
  });

  test("an unknown placeholder in the template", async () => {
    const { model, requests } = fakeModel({});
    const code = codeCheckout();
    writeFile(code, "agents/fixture.md", "For {{owner.nickname}}.\n");
    const h = await run(fixtureAgent(), model, { codeRoot: code });
    expect(h.summary.error).toMatch(/unknown placeholder\(s\) \{\{owner\.nickname\}\}/);
    expect(requests).toHaveLength(0);
  });

  test("a missing check program fails the run before the model, naming it", async () => {
    const { model, requests } = fakeModel({ "notebook/out/ok.md": "ok\n" });
    const h = await run(fixtureAgent(), model, {
      indexes: [["/nonexistent/nb-index"]],
      checks: [["true"], ["/nonexistent/check-kb", "--findings"], ["no-such-check-program", "--findings"]],
    });
    expect(h.summary.status).toBe("failed");
    expect(h.summary.error).toMatch(
      /missing check program\(s\): \/nonexistent\/nb-index, \/nonexistent\/check-kb, no-such-check-program\. The repository's tools provide nb-index, check-kb, check-tasks \(notebook-kit v3\.2\.0 or later\)/,
    );
    expect(requests).toHaveLength(0);
  });

  test("an unknown agent", async () => {
    const { model } = fakeModel({});
    const h = await run(fixtureAgent(), model, { agent: "nope" });
    expect(h.summary).toMatchObject({ agent: "nope", status: "failed", error: expect.stringMatching(/unknown agent/) });
    expect(h.notified).toHaveLength(1);
  });
});

describe("findings the branch already had (the baseline, taken before the model)", () => {
  const OLD = { ...SEED, "notebook/old.md": "[[Nowhere]] BROKEN\n", "notebook/older.md": "BROKEN\n" };

  test("the stub check parses its arguments like the real one", () => {
    const dir = tempDir();
    sh(dir, "git", "init", "--quiet");
    writeFile(dir, "a.md", "BROKEN\n");
    const stub = stubCheck();
    const r = (...args: string[]) => Bun.spawnSync([stub, ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    expect(r("--findings").stdout.toString()).toBe("a.md: broken link\n");
    expect(r("--findings").exitCode).toBe(1);
    expect(r().stdout.toString()).toMatch(/a\.md: broken link\n.*1 problem/);
    expect(r("--bogus").exitCode).toBe(2);
    expect(r("--findings", "--bogus").exitCode).toBe(2);
  });

  test("a clean baseline and a clean finish: pushed, no notice, each check's count 0", async () => {
    const { model } = fakeModel({ "notebook/out/ok.md": "ok\n" });
    const h = await run(fixtureAgent(), model, { checks: [[stubCheck(), "--findings"]] });
    expect(h.summary.status).toBe("pushed");
    expect(h.summary.notices).toBeUndefined();
    expect(h.summary.preexisting).toEqual({ "check-kb": 0 });
  });

  test("only findings the branch had: the run pushes, and the summary counts them by check, with no notice", async () => {
    const { model } = fakeModel({ "notebook/out/ok.md": "ok\n" });
    const agent = fixtureAgent({ finish: () => ({ notices: ["Not synthesized: x"] }) });
    const h = await run(agent, model, { remote: seedRemote(OLD), checks: [["true"], [stubCheck(), "--findings"]] });
    expect(h.summary.status).toBe("pushed");
    expect(remoteFile(h.remote, "notebook/out/ok.md")).toBe("ok\n");
    // Counts, never the findings (they name the repository's files); `meeting-kit report` decides what to alert.
    expect(h.summary.notices).toEqual(["Not synthesized: x"]);
    expect(h.summary.preexisting).toEqual({ true: 0, "check-kb": 2 });
    expect(h.notified).toHaveLength(0);
    // The log, not the summary, names them.
    expect(h.logs.join("\n")).toContain("notebook/old.md: broken link");
  });

  test("one pre-existing finding: counted, and logged every run", async () => {
    const { model } = fakeModel({ "notebook/out/ok.md": "ok\n" });
    const h = await run(fixtureAgent(), model, { remote: seedRemote({ ...SEED, "notebook/old.md": "BROKEN\n" }), checks: [[stubCheck(), "--findings"]] });
    expect(h.summary.notices).toBeUndefined();
    expect(h.summary.preexisting).toEqual({ "check-kb": 1 });
    expect(h.logs.join("\n")).toMatch(/check-kb --findings: 1 pre-existing finding, none new:\nnotebook\/old\.md: broken link/);
  });

  test("a new finding beside pre-existing ones fails the run, naming only the new", async () => {
    const { model } = fakeModel({ "notebook/out/new.md": "BROKEN\n" });
    const h = await run(fixtureAgent(), model, { remote: seedRemote(OLD), checks: [[stubCheck(), "--findings"]] });
    expect(h.summary.status).toBe("failed");
    expect(h.summary.error).toMatch(/check-kb --findings found 1 new finding \(2 more were there before this run\):\nnotebook\/out\/new\.md: broken link$/);
    expect(h.summary.error).not.toContain("notebook/old.md");
    expect(commits(h.remote)).toBe(1);
  });

  test("a new finding on a clean baseline fails the run", async () => {
    const { model } = fakeModel({ "notebook/out/new.md": "BROKEN\n" });
    const h = await run(fixtureAgent(), model, { checks: [[stubCheck(), "--findings"]] });
    expect(h.summary.status).toBe("failed");
    expect(h.summary.error).toMatch(/found 1 new finding:\nnotebook\/out\/new\.md: broken link$/);
    expect(commits(h.remote)).toBe(1);
  });

  test("a check that can't run at the baseline (exit 2) fails the run before the model", async () => {
    const { model, requests } = fakeModel({ "notebook/out/ok.md": "ok\n" });
    const h = await run(fixtureAgent(), model, { checks: [[stubCheck(), "--no-such-flag"]] });
    expect(h.summary.status).toBe("failed");
    expect(h.summary.error).toMatch(/before the model \(exit 2\).*unrecognized arguments: --no-such-flag/s);
    expect(h.summary.error).toMatch(/notebook-kit v3\.2\.0/);
    expect(requests).toHaveLength(0);
    expect(h.notified).toHaveLength(1);
  });

  test("a check that exits 1 without a finding on stdout fails before the model", async () => {
    const { model, requests } = fakeModel({ "notebook/out/ok.md": "ok\n" });
    const h = await run(fixtureAgent(), model, { checks: [["sh", "-c", "echo broken link >&2; exit 1"]] });
    expect(h.summary.error).toMatch(/exit 1 without a finding on stdout.*broken link/s);
    expect(requests).toHaveLength(0);
  });

  test("an index that fails at the baseline fails the run before the model", async () => {
    const { model, requests } = fakeModel({ "notebook/out/ok.md": "ok\n" });
    const h = await run(fixtureAgent(), model, { indexes: [["sh", "-c", "echo no index >&2; exit 3"]] });
    expect(h.summary.error).toMatch(/before the model \(exit 3\).*no index/s);
    expect(requests).toHaveLength(0);
  });

  test("the baseline's checks see the index, and the model then starts from the untouched clone", async () => {
    // A problem that shows only in the generated index: present before the run, so it doesn't block it.
    const index = ["sh", "-c", "echo 'BROKEN index' > notebook/index.md; mkdir -p .local; echo c > .local/cache"];
    let untouched: boolean | undefined;
    const model: ModelRunner = {
      async run(request) {
        untouched = sh(request.cwd, "git", "status", "--porcelain", "--ignored") === "";
        writeFile(request.cwd, "notebook/out/ok.md", "ok\n");
        return { ok: true, cost: 0.1, turns: 1 };
      },
    };
    const h = await run(fixtureAgent(), model, { indexes: [index], checks: [[stubCheck(), "--findings"]] });
    expect(untouched).toBe(true);
    expect(h.summary.status).toBe("pushed");
    expect(h.summary.preexisting).toEqual({ "check-kb": 1 });
    expect(remoteFile(h.remote, "notebook/index.md")).toBe("BROKEN index\n");
  });

  test("a replay takes its baseline again on the fresh clone: a finding another writer pushed meanwhile doesn't block it", async () => {
    const remote = seedRemote(SEED);
    const { model } = fakeModel({ "notebook/out/mine.md": "mine\n" }, {}, () => pushConcurrent(remote, { "notebook/theirs.md": "BROKEN\n" }));
    const h = await run(fixtureAgent(), model, { remote, checks: [[stubCheck(), "--findings"]] });
    expect(h.summary.status).toBe("pushed");
    expect(remoteLog(remote)).toEqual(["meeting-synthesis: create 1 file", "concurrent", "seed"]);
    expect(h.summary.preexisting).toEqual({ "check-kb": 1 });
  });

  test("a replay still fails on the run's own new finding", async () => {
    const remote = seedRemote({ ...SEED, "notebook/old.md": "BROKEN\n" });
    const { model } = fakeModel({ "notebook/out/mine.md": "BROKEN\n" }, {}, () => pushConcurrent(remote, { "notebook/theirs.md": "BROKEN\n" }));
    const h = await run(fixtureAgent(), model, { remote, checks: [[stubCheck(), "--findings"]] });
    expect(h.summary.status).toBe("failed");
    expect(h.summary.error).toMatch(/found 1 new finding \(1 more was there before this run\):\nnotebook\/out\/mine\.md: broken link$/);
    expect(remoteFile(remote, "notebook/out/mine.md")).toBeNull();
  });
});

describe("the remote moved", () => {
  test("replays the created files and finish on a fresh clone, then pushes", async () => {
    const remote = seedRemote(SEED);
    const { model } = fakeModel({ "notebook/out/mine.md": "mine\n" }, {}, () =>
      pushConcurrent(remote, { [DAILY]: "- notebook/out/theirs.md\n", "notebook/out/theirs.md": "theirs\n" }, true),
    );
    const h = await run(fixtureAgent(), model, { remote });
    expect(h.summary.status).toBe("pushed");
    expect(remoteLog(remote)).toEqual(["meeting-synthesis: create 1 file", "concurrent", "seed"]);
    expect(remoteFile(remote, DAILY)).toBe("# 2026-11-06\n\n## Work\n- notebook/out/theirs.md\n- notebook/out/mine.md\n");
    expect(remoteFile(remote, "notebook/out/theirs.md")).toBe("theirs\n");
    expect(h.logs.some((l) => /push rejected/.test(l))).toBe(true);
  });

  test("a created file that now exists on the remote is a conflict", async () => {
    const remote = seedRemote(SEED);
    const { model } = fakeModel({ "notebook/out/same.md": "mine\n" }, {}, () =>
      pushConcurrent(remote, { "notebook/out/same.md": "theirs\n" }),
    );
    const h = await run(fixtureAgent(), model, { remote });
    expect(h.summary.status).toBe("failed");
    expect(h.summary.error).toMatch(/conflict.*notebook\/out\/same\.md/s);
    expect(remoteFile(remote, "notebook/out/same.md")).toBe("theirs\n");
  });

  test("gives up after three attempts", async () => {
    const remote = seedRemote(SEED);
    const racer = join(tempDir(), "racer.sh");
    // A "check" that lets another writer push before every attempt's push (not at the baseline, before the model).
    writeFileSync(
      racer,
      `set -e; test -e notebook/out/mine.md || exit 0; d=$(mktemp -d); git clone -q ${remote} $d/w; cd $d/w; echo $$ > race-$(date +%s%N).md; git add -A; ` +
        `git -c user.name=r -c user.email=r@x.invalid -c commit.gpgsign=false commit -qm race; git push -q origin HEAD:main`,
    );
    const { model } = fakeModel({ "notebook/out/mine.md": "mine\n" });
    const h = await run(fixtureAgent(), model, { remote, checks: [["sh", racer]] });
    expect(remoteLog(remote).filter((s) => s === "race")).toHaveLength(3);
    expect(h.summary.status).toBe("failed");
    expect(h.summary.error).toMatch(/3 attempts/);
    expect(remoteFile(remote, "notebook/out/mine.md")).toBeNull();
  });
});

describe("dry run and keep", () => {
  test("dry run prints the prompt and args, and calls no model", async () => {
    const { model, requests } = fakeModel({});
    const h = await run(fixtureAgent(), model, { dryRun: true });
    expect(h.summary).toEqual({ agent: AGENT, status: "dry-run", created: [], cost: null, output: null });
    expect(requests).toHaveLength(0);
    const text = h.printed.join("\n");
    expect(text).toContain("Write the notes for 2026-11-06.");
    expect(text).toContain('"--allowedTools"');
    expect(text).toContain('"Read,Write"');
    expect(commits(h.remote)).toBe(1);
  });

  test("dry run with nothing to do", async () => {
    const { model } = fakeModel({});
    const h = await run(fixtureAgent({ prepare: () => null }), model, { dryRun: true });
    expect(h.summary.status).toBe("nothing-to-do");
  });

  test("--keep leaves the clone in place", async () => {
    const { model, requests } = fakeModel({ "notebook/out/ok.md": "ok\n" });
    const h = await run(fixtureAgent(), model, { keep: true });
    expect(h.summary.status).toBe("pushed");
    expect(existsSync(join(requests[0]!.cwd, "notebook/out/ok.md"))).toBe(true);
    expect(h.logs.some((l) => l.includes(requests[0]!.cwd))).toBe(true);
  });
});

describe("default checks", () => {
  test("without a tools directory: the index and the checks (findings only) from PATH", () => {
    expect(defaultChecks()).toEqual({ indexes: [["nb-index"]], checks: [["check-kb", "--findings"], ["check-tasks", "--findings"]] });
    expect(defaultChecks("")).toEqual({ indexes: DEFAULT_INDEXES, checks: DEFAULT_CHECKS });
  });

  test("with a tools directory: the same programs from it", () => {
    const tools = { indexes: [["/opt/tools/bin/nb-index"]], checks: [["/opt/tools/bin/check-kb", "--findings"], ["/opt/tools/bin/check-tasks", "--findings"]] };
    expect(defaultChecks("/opt/tools/bin")).toEqual(tools);
    expect(defaultChecks("/opt/tools/bin/")).toEqual(tools);
  });
});

describe("--here: in the checkout it runs in (a pot dispatch clone), committing and never pushing", () => {
  function checkout(remote: string): string {
    const dir = join(tempDir("here-"), "vault");
    sh(tempDir(), "git", "clone", "--quiet", remote, dir);
    return dir;
  }
  const log = (dir: string, format = "%s") => sh(dir, "git", "log", `--format=${format}`).trim().split("\n");

  test("the model creates, finish appends, checks pass, commit; the remote is untouched", async () => {
    const remote = seedRemote(SEED);
    const here = checkout(remote);
    const marker = join(tempDir(), "checks.log");
    const { model, requests } = fakeModel({ "notebook/out/2026-11-06-sync.md": "# Sync\n" });
    const h = await run(fixtureAgent(), model, { remote, here, checks: [["sh", "-c", `pwd >> ${marker}`]] });
    expect(h.summary).toEqual({ agent: AGENT, status: "committed", created: ["notebook/out/2026-11-06-sync.md"], cost: 0.25, output: null, preexisting: { sh: 0 } });
    expect(requests[0]!.cwd).toBe(here);
    expect(readFileSync(marker, "utf8")).toBe(`${here}\n${here}\n`);
    expect(log(here, "%an <%ae>|%s")[0]).toBe("Test Agents <agents@example.invalid>|meeting-synthesis: create 1 file");
    expect(readFileSync(join(here, DAILY), "utf8")).toBe("# 2026-11-06\n\n## Work\n- notebook/out/2026-11-06-sync.md\n");
    expect(sh(here, "git", "status", "--porcelain")).toBe("");
    expect(commits(remote)).toBe(1);
    expect(existsSync(here)).toBe(true);
  });

  test("nothing to commit is no-changes; nothing to do leaves the checkout alone", async () => {
    const remote = seedRemote(SEED);
    const here = checkout(remote);
    const idle = await run(fixtureAgent({ finish: undefined }), fakeModel({}).model, { remote, here });
    expect(idle.summary.status).toBe("no-changes");
    const none = await run(fixtureAgent({ prepare: () => null }), fakeModel({}).model, { remote, here });
    expect(none.summary.status).toBe("nothing-to-do");
    expect(log(here)).toHaveLength(1);
  });

  test("a checkout with changes (ignored files too) is refused before the model runs", async () => {
    const remote = seedRemote(SEED);
    for (const [path, content] of [["notes.md", "mine\n"], [".local/cache", "c\n"]] as const) {
      const here = checkout(remote);
      writeFile(here, path, content);
      const { model, requests } = fakeModel({ "notebook/out/x.md": "x\n" });
      const h = await run(fixtureAgent(), model, { remote, here });
      expect(h.summary.status).toBe("failed");
      expect(h.summary.error).toMatch(/--here needs a clean checkout/);
      expect(requests).toHaveLength(0);
      expect(readFileSync(join(here, path), "utf8")).toBe(content);
    }
  });

  test("the baseline leaves the checkout as it was, for the model and after a failed baseline", async () => {
    const remote = seedRemote(SEED);
    const index = ["sh", "-c", `echo x >> ${DAILY}; echo i > notebook/index.md; mkdir -p .local; echo c > .local/cache`];
    const here = checkout(remote);
    let untouched: boolean | undefined;
    const model: ModelRunner = {
      async run(request) {
        untouched = sh(request.cwd, "git", "status", "--porcelain", "--ignored") === "";
        writeFile(request.cwd, "notebook/out/ok.md", "ok\n");
        return { ok: true, cost: 0.1, turns: 1 };
      },
    };
    const ok = await run(fixtureAgent(), model, { remote, here, indexes: [index], checks: [[stubCheck(), "--findings"]] });
    expect(ok.summary.status).toBe("committed");
    expect(untouched).toBe(true);

    const failed = checkout(remote);
    const h = await run(fixtureAgent(), fakeModel({}).model, { remote, here: failed, indexes: [index], checks: [[stubCheck(), "--bogus"]] });
    expect(h.summary.error).toMatch(/before the model \(exit 2\)/);
    expect(sh(failed, "git", "status", "--porcelain", "--ignored")).toBe("");
    expect(log(failed)).toHaveLength(1);
  });

  test("a write outside the scope fails and commits nothing", async () => {
    const remote = seedRemote(SEED);
    const here = checkout(remote);
    const h = await run(fixtureAgent(), fakeModel({ "README.md": "changed\n" }).model, { remote, here });
    expect(h.summary.status).toBe("failed");
    expect(h.summary.error).toMatch(/write scope violated by the model/);
    expect(log(here)).toHaveLength(1);
  });
});
