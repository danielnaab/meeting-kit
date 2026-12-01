/**
 * meeting-kit: the kit's one command.
 *
 *   meeting-kit run <agent> [--meeting ID [--why TEXT] | --input JSON] [--dry-run] [--keep] [--remote URL | --here] [--mcp-config PATH] [--today DATE]
 *   meeting-kit write-scope --agent NAME BASE..TIP   the host's check of an agent's commits before a push
 *   meeting-kit meetings [--json] [--date DATE] [--root DIR]   the meetings `run meeting-briefing --meeting` accepts
 *   meeting-kit capture [--root DIR] [FILE]      land a transcript in the vault; prints its path
 *   meeting-kit render [--root DIR] [--check]    write (or check) the repository's windmill/ tree and Forgejo workflow
 *   meeting-kit report ... RESULTS               the Forgejo workflow's end: review its runs, alert, fail on a failure
 *   meeting-kit version                          the kit's version (CHANGELOG.md's newest heading)
 *
 * A consuming repository gets it in its tools (pattern.nix builds nix/package.nix from tuteur's store copy of the
 * kit's submodule), never from its own source, so the repository's content never enters the Nix store.
 */
import { kitVersion } from "./version.ts";

export const USAGE = `usage: meeting-kit <command> [args]
  run <agent> [options]      run one meeting agent (meeting-kit run --help)
  write-scope --agent NAME BASE..TIP
                             check an agent's commits against its write scope, on the host, before a push
  meetings [--json] [--date YYYY-MM-DD] [--root DIR]
                             list the day's meetings, by the ID \`run meeting-briefing --meeting\` takes
  capture [--root DIR] [FILE]
                             land a transcript (FILE, or stdin) in the vault and print its path
  render [--root DIR] [--check]
                             write the repository's windmill/ tree and Forgejo workflow from meeting-kit.yaml
                             (--check: report drift)
  report --workflow NAME --run ID --url URL [--alert-command CMD] [--preexisting-state FILE] RESULTS
                             the Forgejo workflow's end: review its runs, alert the owner, fail on a failure
  version                    print the kit's version`;

export { kitVersion };

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case "run": {
      const { main: run } = await import("./runner/run.ts");
      return run(rest, {
        env: process.env,
        stdout: (line) => console.log(line),
        stderr: (line) => console.error(line),
      });
    }
    case "write-scope": {
      const { main: writeScope } = await import("./runner/writescope.ts");
      return writeScope(rest, {
        cwd: process.cwd(),
        stdout: (line) => console.log(line),
        stderr: (line) => console.error(line),
      });
    }
    case "meetings": {
      const { main: meetings } = await import("./meetings/command.ts");
      return meetings(rest, {
        env: process.env,
        stdout: (line) => console.log(line),
        stderr: (line) => console.error(line),
      });
    }
    case "capture": {
      const { main: capture } = await import("./capture/capture.ts");
      return capture(rest, {
        stdout: (line) => console.log(line),
        stderr: (line) => console.error(line),
        stdin: () => Bun.stdin.text(),
      });
    }
    case "report": {
      const { main: report } = await import("./forgejo/report.ts");
      return report(rest, { stdout: (line) => console.log(line), stderr: (line) => console.error(line) });
    }
    case "render": {
      const { main: render } = await import("./windmill/render.ts");
      return render(rest);
    }
    case "version":
    case "--version":
      console.log(kitVersion());
      return 0;
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(USAGE);
      return command === undefined ? 2 : 0;
    default:
      console.error(`unknown command ${command}\n${USAGE}`);
      return 2;
  }
}

if (import.meta.main) process.exit(await main(Bun.argv.slice(2)));
