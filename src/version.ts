/** The kit's version: CHANGELOG.md's newest heading (`meeting-kit version`, and the rendered tree's marker). */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const KIT_ROOT = resolve(import.meta.dir, "..");

export function kitVersion(root = KIT_ROOT): string {
  const match = readFileSync(join(root, "CHANGELOG.md"), "utf8").match(/^## (v\d+\.\d+\.\d+\S*)/m);
  return match ? match[1]! : "unreleased";
}
