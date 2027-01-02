import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { TestProject } from "vitest/node";

const repoRoot = join(import.meta.dirname, "..", "..");

function build(): void {
  execFileSync("npm", ["run", "build"], { cwd: repoRoot, stdio: "inherit" });
}

/** Builds dist/ once, before any test file starts. Test files run in parallel,
 * so one that built dist/ itself could break another that is running the CLI. */
export default function setup(project: TestProject): void {
  // Watch mode: a throw here would end the watch, so report the failure instead.
  // Registered before the first build, so reruns rebuild even if that one fails.
  project.onTestsRerun(() => {
    try {
      build();
    } catch (err) {
      console.error(`dist/ build failed, CLI tests may be wrong: ${(err as Error).message}`);
    }
  });
  build();
}
