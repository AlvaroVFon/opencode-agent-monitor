import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";

// ---------------------------------------------------------------------------
// Release pipeline — static configuration analysis
// ---------------------------------------------------------------------------
//
// The release used to be a bare `pnpm publish`, which publishes whatever
// version sits in package.json and fails with E403 once that version already
// exists on the registry. Bumping was a manual `pnpm prepare-release` step, so
// every merge to main without it broke the workflow.
//
// The release is now driven by semantic-release, which derives the bump from
// the conventional commits that the commitlint hook already enforces. As with
// the TUI wiring test, we assert on the source structure: workflow YAML has no
// runtime behaviour the test runner can exercise.
// ---------------------------------------------------------------------------

const ROOT = path.join(import.meta.dirname, "..", "..", "..");

const RELEASE_CONFIG_PATH = path.join(ROOT, ".releaserc.json");
const RELEASE_WORKFLOW_PATH = path.join(
  ROOT,
  ".github",
  "workflows",
  "release.yml",
);
const PACKAGE_JSON_PATH = path.join(ROOT, "package.json");

function readJson(filePath: string): Record<string, any> {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function readWorkflow(): string {
  return fs.readFileSync(RELEASE_WORKFLOW_PATH, "utf8");
}

describe("release pipeline", () => {
  it("releases from main through semantic-release", () => {
    const config = readJson(RELEASE_CONFIG_PATH);

    assert.deepEqual(config.branches, ["main"]);
  });

  it("runs the plugins needed to bump, publish and announce the release", () => {
    const config = readJson(RELEASE_CONFIG_PATH);
    const plugins: string[] = config.plugins.map((plugin: unknown) =>
      Array.isArray(plugin) ? String(plugin[0]) : String(plugin),
    );

    for (const required of [
      "@semantic-release/commit-analyzer",
      "@semantic-release/release-notes-generator",
      "@semantic-release/changelog",
      "@semantic-release/npm",
      "@semantic-release/github",
    ]) {
      assert.ok(
        plugins.includes(required),
        `release config must load ${required}; got ${plugins.join(", ")}`,
      );
    }
  });

  it("does not push the release commit back to main", () => {
    // main enforces `required_signatures` and the `update` rule, and its
    // ruleset only lets repository admins bypass them. @semantic-release/git
    // pushes an unsigned commit with the workflow token, so keeping it would
    // abort the run before npm publish. The tag is the source of truth.
    const config = readJson(RELEASE_CONFIG_PATH);
    const plugins: string[] = config.plugins.map((plugin: unknown) =>
      Array.isArray(plugin) ? String(plugin[0]) : String(plugin),
    );

    assert.ok(
      !plugins.includes("@semantic-release/git"),
      "main is protected against direct pushes; drop @semantic-release/git",
    );
  });

  it("publishes through semantic-release instead of a bare pnpm publish", () => {
    const workflow = readWorkflow();

    assert.match(workflow, /pnpm exec semantic-release/);
    assert.doesNotMatch(workflow, /run: pnpm publish/);
  });

  it("grants the permissions semantic-release needs", () => {
    const workflow = readWorkflow();

    assert.match(workflow, /contents: write/);
    assert.match(workflow, /id-token: write/);
  });

  it("feeds the npm token to both the release plugin and setup-node", () => {
    const workflow = readWorkflow();

    // @semantic-release/npm reads NPM_TOKEN, but actions/setup-node writes a
    // .npmrc pointing at NODE_AUTH_TOKEN. Leaving the latter unset makes every
    // registry call authenticate with an empty token.
    assert.match(workflow, /NPM_TOKEN: \$\{\{ secrets\.NPM_TOKEN \}\}/);
    assert.match(workflow, /NODE_AUTH_TOKEN: \$\{\{ secrets\.NPM_TOKEN \}\}/);
  });

  it("no longer exposes a manual release script", () => {
    const pkg = readJson(PACKAGE_JSON_PATH);

    assert.equal(pkg.scripts["prepare-release"], undefined);
    assert.ok(
      !fs.existsSync(path.join(ROOT, "scripts", "release.mts")),
      "scripts/release.mts was replaced by semantic-release",
    );
  });

  it("pins the release toolchain to exact versions", () => {
    // Everything else in this repo is pinned; letting the release toolchain
    // float is the worst place for it, since a minor bump can change the
    // pipeline behaviour or drop the Node version the repo builds on.
    const pkg = readJson(PACKAGE_JSON_PATH);
    const releaseDeps = Object.entries<string>(pkg.devDependencies).filter(
      ([name]) => name.includes("semantic-release"),
    );

    assert.ok(
      releaseDeps.length > 0,
      "release toolchain must be a devDependency",
    );

    for (const [name, range] of releaseDeps) {
      assert.match(
        range,
        /^\d+\.\d+\.\d+$/,
        `${name} must be pinned exactly, got "${range}"`,
      );
    }
  });

  it("syncs the released version back to develop through a pull request", () => {
    // main only lets repository admins bypass its ruleset, so the release
    // cannot push the bump itself. A PR to develop keeps the repository in
    // sync without weakening the branch protection.
    const workflow = readWorkflow();

    assert.match(workflow, /git diff --quiet/);
    assert.match(workflow, /gh pr create/);
    assert.match(workflow, /--base develop/);
    assert.doesNotMatch(workflow, /git push origin (main|develop)/);
  });
});
