// Deterministic, AWS-safe sandbox identity derived from a git branch name
// (or an explicit override).
//
// Constraints enforced here match infra/aws/environments/sandbox/variables.tf
// and the downstream limits of modules/control-plane:
// - Prefix `llp-sbx-` isolates sandbox resources and IAM permissions from `dev`.
// - Total length <= 28 chars so `${name}-control-plane-stream-publisher-role`
//   stays within AWS IAM's 64-character role name limit (28 + 36 = 64).
// - Strips Cognito's reserved domain substrings (`aws`, `amazon`, `cognito`)
//   so branches like `aws-serverless-migration` never fail Cognito domain creation.
// - Appends a 6-hex-char SHA-256 hash of the raw branch name so distinct
//   branches with similar prefixes or punctuation never collide.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

export const SANDBOX_PREFIX = "llp-sbx-";
export const MAX_SANDBOX_NAME_LENGTH = 28;
const HASH_LENGTH = 6;
// 28 - len("llp-sbx-") - len("-") - 6 = 13
const MAX_LABEL_LENGTH = MAX_SANDBOX_NAME_LENGTH - SANDBOX_PREFIX.length - 1 - HASH_LENGTH;
const RESERVED_COGNITO_WORDS_GLOBAL = /(?:amazon|cognito|aws)/gi;
const RESERVED_COGNITO_WORDS_TEST = /(?:amazon|cognito|aws)/i;
const VALID_SANDBOX_NAME = /^llp-sbx-[a-z0-9][a-z0-9-]{1,19}$/;

function scrubReservedWords(value) {
  let current = value;
  for (;;) {
    const next = current.replace(RESERVED_COGNITO_WORDS_GLOBAL, "");
    if (next === current) return current;
    current = next;
  }
}

export function assertValidSandboxName(name) {
  if (
    typeof name !== "string" ||
    name.length > MAX_SANDBOX_NAME_LENGTH ||
    !VALID_SANDBOX_NAME.test(name) ||
    name.endsWith("-") ||
    RESERVED_COGNITO_WORDS_TEST.test(name)
  ) {
    throw new Error(
      `Invalid sandbox name ${JSON.stringify(name)}: must match ${VALID_SANDBOX_NAME}, be <= ${MAX_SANDBOX_NAME_LENGTH} chars, not end with '-', and not contain aws, amazon, or cognito`,
    );
  }
}

export function normalizeBranchName(branch) {
  const trimmed = String(branch ?? "").trim().replace(/^refs\/heads\//, "");
  if (!trimmed) throw new Error("A git branch name (or --sandbox override) is required");
  return trimmed;
}

export function deriveSandboxIdentity({ branch, sandboxOverride } = {}) {
  const rawOverride = typeof sandboxOverride === "string" ? sandboxOverride.trim() : "";
  if (rawOverride) {
    const lowered = rawOverride.toLowerCase();
    const sandboxName = lowered.startsWith(SANDBOX_PREFIX) ? lowered : `${SANDBOX_PREFIX}${lowered}`;
    assertValidSandboxName(sandboxName);
    const slug = sandboxName.slice(SANDBOX_PREFIX.length);
    const cleanBranch = typeof branch === "string" && branch.trim() ? normalizeBranchName(branch) : slug;
    return {
      branch: cleanBranch,
      slug,
      sandboxName,
      stateKey: `learning-lab-platform/sandboxes/${slug}/terraform.tfstate`,
      appUrl: `https://${sandboxName}.sandbox.local`,
    };
  }

  const cleanBranch = normalizeBranchName(branch);
  const hash = createHash("sha256").update(cleanBranch).digest("hex").slice(0, HASH_LENGTH);
  const sanitized = scrubReservedWords(cleanBranch.toLowerCase().replace(/[^a-z0-9]+/g, "-"))
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  const label = sanitized.slice(0, MAX_LABEL_LENGTH).replace(/-+$/g, "") || "b";
  const slug = `${label}-${hash}`;
  const sandboxName = `${SANDBOX_PREFIX}${slug}`;
  assertValidSandboxName(sandboxName);

  return {
    branch: cleanBranch,
    slug,
    sandboxName,
    stateKey: `learning-lab-platform/sandboxes/${slug}/terraform.tfstate`,
    appUrl: `https://${sandboxName}.sandbox.local`,
  };
}

export function detectCurrentBranch(env = process.env) {
  const fromEnv = env.SANDBOX_BRANCH || env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME;
  if (fromEnv && fromEnv.trim()) return normalizeBranchName(fromEnv);
  try {
    const out = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).trim();
    if (out && out !== "HEAD") return out;
    const sha = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { encoding: "utf8" }).trim();
    return `detached-${sha}`;
  } catch (error) {
    throw new Error(`Could not detect current git branch (pass --branch): ${error.message}`);
  }
}

export function readFlagValue(argv, index, flag) {
  const value = argv[index + 1];
  if (typeof value !== "string" || !value.trim() || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

export function resolveSandboxIdentityFromArgs(argv = [], env = process.env) {
  let branch;
  let sandboxOverride = env.SANDBOX_NAME_OVERRIDE || undefined;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--branch") {
      branch = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg === "--sandbox") {
      sandboxOverride = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg === "--json") {
      json = true;
    } else {
      throw new Error(`[sandbox-name] unknown argument: ${arg}`);
    }
  }
  const resolvedBranch = branch ?? detectCurrentBranch(env);
  return { identity: deriveSandboxIdentity({ branch: resolvedBranch, sandboxOverride }), json };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { identity, json } = resolveSandboxIdentityFromArgs(process.argv.slice(2));
    if (json) {
      console.log(JSON.stringify(identity, null, 2));
    } else {
      console.log(identity.sandboxName);
    }
  } catch (error) {
    console.error(error.message ?? error);
    process.exitCode = 1;
  }
}
