import assert from "node:assert/strict";
import test from "node:test";
import {
  assertValidSandboxName,
  deriveSandboxIdentity,
  detectCurrentBranch,
  MAX_SANDBOX_NAME_LENGTH,
  resolveSandboxIdentityFromArgs,
} from "./sandbox-name.mjs";

test("derives a valid, Cognito-safe sandbox name for aws-serverless-migration", () => {
  const id = deriveSandboxIdentity({ branch: "aws-serverless-migration" });
  assert.equal(id.branch, "aws-serverless-migration");
  assert.ok(id.sandboxName.startsWith("llp-sbx-"));
  assert.ok(id.sandboxName.length <= MAX_SANDBOX_NAME_LENGTH);
  assert.doesNotMatch(id.sandboxName, /(?:aws|amazon|cognito)/i);
  // Longest IAM role in modules/control-plane: `${name}-control-plane-stream-publisher-role` (+36)
  assert.ok(`${id.sandboxName}-control-plane-stream-publisher-role`.length <= 64);
  assert.equal(id.stateKey, `learning-lab-platform/sandboxes/${id.slug}/terraform.tfstate`);
  assert.equal(id.appUrl, `https://${id.sandboxName}.sandbox.local`);
});

test("falls back cleanly when a branch contains only reserved words or punctuation", () => {
  for (const branch of ["aws", "amazon/cognito-aws", "aawsws", "---"]) {
    const id = deriveSandboxIdentity({ branch });
    assertValidSandboxName(id.sandboxName);
    assert.match(id.slug, /^b-[0-9a-f]{6}$/);
  }
});

test("long branches and punctuation variants do not collide and never end with a hyphen", () => {
  const a = deriveSandboxIdentity({ branch: "feature/very-long-branch-name-alpha-123456" });
  const b = deriveSandboxIdentity({ branch: "feature/very-long-branch-name-beta-789012" });
  const c = deriveSandboxIdentity({ branch: "feat/foo-bar" });
  const d = deriveSandboxIdentity({ branch: "feat_foo_bar" });

  for (const id of [a, b, c, d]) {
    assertValidSandboxName(id.sandboxName);
    assert.ok(!id.sandboxName.endsWith("-"));
  }
  assert.notEqual(a.sandboxName, b.sandboxName);
  assert.notEqual(c.sandboxName, d.sandboxName);
});

test("strips refs/heads/ prefix identically to the plain branch name", () => {
  const plain = deriveSandboxIdentity({ branch: "feat/ci-sandbox" });
  const ref = deriveSandboxIdentity({ branch: "refs/heads/feat/ci-sandbox" });
  assert.deepEqual(plain, ref);
});

test("supports explicit sandbox overrides with or without llp-sbx- prefix and rejects unsafe names", () => {
  const short = deriveSandboxIdentity({ branch: "ignored", sandboxOverride: "smoke-1" });
  assert.equal(short.sandboxName, "llp-sbx-smoke-1");
  assert.equal(short.slug, "smoke-1");

  const prefixed = deriveSandboxIdentity({ branch: "ignored", sandboxOverride: "llp-sbx-smoke-2" });
  assert.equal(prefixed.sandboxName, "llp-sbx-smoke-2");

  assert.throws(() => deriveSandboxIdentity({ sandboxOverride: "aws-test" }), /Invalid sandbox name/);
  assert.throws(() => deriveSandboxIdentity({ sandboxOverride: "cognito-1" }), /Invalid sandbox name/);
  assert.throws(() => deriveSandboxIdentity({ sandboxOverride: "this-override-is-way-too-long" }), /Invalid sandbox name/);
  assert.throws(() => deriveSandboxIdentity({ sandboxOverride: "bad-" }), /Invalid sandbox name/);
});

test("detectCurrentBranch prioritizes SANDBOX_BRANCH, GITHUB_HEAD_REF, then GITHUB_REF_NAME", () => {
  assert.equal(
    detectCurrentBranch({
      SANDBOX_BRANCH: "refs/heads/feat/primary",
      GITHUB_HEAD_REF: "feat/pr",
      GITHUB_REF_NAME: "main",
    }),
    "feat/primary",
  );
  assert.equal(
    detectCurrentBranch({
      GITHUB_HEAD_REF: "feat/pr",
      GITHUB_REF_NAME: "main",
    }),
    "feat/pr",
  );
  assert.equal(detectCurrentBranch({ GITHUB_REF_NAME: "main" }), "main");
});

test("resolveSandboxIdentityFromArgs parses flags and rejects missing or malformed values", () => {
  const parsed = resolveSandboxIdentityFromArgs(["--branch", "feat/demo", "--json"], {});
  assert.equal(parsed.json, true);
  assert.equal(parsed.identity.branch, "feat/demo");

  const overridden = resolveSandboxIdentityFromArgs(["--sandbox", "smoke-9"], { SANDBOX_BRANCH: "main" });
  assert.equal(overridden.identity.sandboxName, "llp-sbx-smoke-9");
  assert.equal(overridden.identity.branch, "main");

  assert.throws(() => resolveSandboxIdentityFromArgs(["--branch"], {}), /--branch requires a value/);
  assert.throws(() => resolveSandboxIdentityFromArgs(["--branch", "--json"], {}), /--branch requires a value/);
  assert.throws(() => resolveSandboxIdentityFromArgs(["--sandbox", "   "], {}), /--sandbox requires a value/);
  assert.throws(() => resolveSandboxIdentityFromArgs(["--bogus"], {}), /unknown argument/);
});
