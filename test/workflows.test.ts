import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import { describe, expect, it } from "vitest";

// Cheap, offline substitute for `actionlint`: every workflow file must at
// least be syntactically valid YAML with a `jobs` map, and the release safety
// invariants (npm publishes only when the version on main has no tag yet, via
// OIDC; the tag comes last; CI never `npm publish`es; no Python/PyPI workflow comes back
// now that the repo is TypeScript-only) must hold structurally, not just by
// convention.

const WORKFLOWS_DIR = join(import.meta.dirname, "..", ".github", "workflows");

function loadWorkflow(file: string): Record<string, unknown> {
  const text = readFileSync(join(WORKFLOWS_DIR, file), "utf-8");
  const doc = yaml.load(text);
  if (typeof doc !== "object" || doc === null) {
    throw new Error(`${file}: did not parse to a YAML mapping`);
  }
  return doc as Record<string, unknown>;
}

describe("workflow YAML is well-formed", () => {
  const files = readdirSync(WORKFLOWS_DIR).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"));

  it("found the expected workflow files", () => {
    expect(files.sort()).toEqual(
      [
        "ci.yml",
        "claude-code-review.yml",
        "docker-publish.yml",
        "gitleaks.yml",
        "release.yml",
      ].sort(),
    );
  });

  it.each(files)("%s parses as YAML with a top-level `jobs` map", (file) => {
    const doc = loadWorkflow(file);
    expect(doc.jobs).toBeTypeOf("object");
    expect(doc.jobs).not.toBeNull();
  });
});

describe("ci.yml", () => {
  const doc = loadWorkflow("ci.yml");

  it("runs on push to main and on pull_request, never on tags", () => {
    // js-yaml parses the bare `on:` key as the boolean `true` (YAML 1.1
    // truthy scalar) — read via the string key regardless.
    const on = doc.on as Record<string, unknown>;
    expect(on.push).toBeTypeOf("object");
    expect((on.push as Record<string, unknown>).tags).toBeUndefined();
    expect(on).toHaveProperty("pull_request");
  });

  it("never calls npm publish", () => {
    const text = JSON.stringify(doc);
    expect(text).not.toMatch(/npm publish/);
  });

  it("runs npm run build so build-config regressions surface in PR CI", () => {
    const text = JSON.stringify(doc);
    expect(text).toMatch(/npm run build/);
  });
});

describe("release.yml", () => {
  const doc = loadWorkflow("release.yml");
  const jobs = doc.jobs as Record<string, Record<string, unknown>>;
  const steps = (job: string) => (jobs[job]?.steps ?? []) as Record<string, unknown>[];
  const script = (job: string) =>
    steps(job)
      .map((s) => String(s.run ?? ""))
      .join("\n");

  it("runs on pushes to main (release on merge) and by hand, never on tags or pull_request", () => {
    const on = doc.on as Record<string, unknown>;
    expect(Object.keys(on).sort()).toEqual(["push", "workflow_dispatch"]);
    expect(on.push).toEqual({ branches: ["main"] });
    // A manual run can pick any branch; only main may release.
    expect(jobs.plan?.if).toBe("github.ref == 'refs/heads/main'");
  });

  it("publishes only when the version has no tag yet and has a CHANGELOG section", () => {
    // A plain push to main must never publish — only merging a version bump
    // (owner-only) does.
    expect(script("plan")).toMatch(/RELEASE=false\n.*refs\/tags\/v\$VERSION/);
    expect(script("plan")).toMatch(/::error::CHANGELOG\.md has no/);
    expect(script("plan")).not.toMatch(/npm publish/);
    expect(jobs.npm?.needs).toBe("plan");
    expect(jobs.npm?.if).toBe("needs.plan.outputs.release == 'true'");
    const publish = steps("npm").find((s) => s.name === "Publish");
    expect(publish?.if).toBe("needs.plan.outputs.on-npm == 'false'");
  });

  it("tags last, after npm serves the version and the image is pushed", () => {
    const names = steps("npm").map((s) => s.name);
    expect(names.indexOf("Wait until npm serves the version")).toBeGreaterThan(
      names.indexOf("Publish"),
    );
    expect(jobs.image?.needs).toEqual(["plan", "npm"]);
    expect(jobs.tag?.needs).toEqual(["plan", "npm", "image"]);
    expect(script("tag")).toMatch(/git push origin/);
    // An `if` with always()/!cancelled() would let these run after a failure.
    expect(jobs.image?.if).toBeUndefined();
    expect(jobs.tag?.if).toBeUndefined();
  });

  it("requests OIDC id-token permission for npm trusted publishing", () => {
    const perms = jobs.npm?.permissions as Record<string, string> | undefined;
    expect(perms?.["id-token"]).toBe("write");
  });

  it("publishes with --provenance --access public and no token secret", () => {
    const text = JSON.stringify(doc);
    expect(text).toMatch(/npm publish/);
    expect(text).toMatch(/--provenance/);
    expect(text).toMatch(/--access(\s|['"]| )public|--access.{0,3}public/);
    // No NODE_AUTH_TOKEN / NPM_TOKEN wiring — trusted publishing needs none.
    expect(text).not.toMatch(/NODE_AUTH_TOKEN/);
    expect(text).not.toMatch(/NPM_TOKEN/);
  });

  it("creates a GitHub Release", () => {
    const text = JSON.stringify(doc);
    expect(text).toMatch(/gh-release|gh release create/);
  });
});

describe("no Python tooling", () => {
  it.each(readdirSync(WORKFLOWS_DIR))("%s never installs Python or publishes to PyPI", (file) => {
    const text = readFileSync(join(WORKFLOWS_DIR, file), "utf-8");
    expect(text).not.toMatch(/setup-python|pypi|pip install|uv (tool|pip|sync)/i);
  });
});
