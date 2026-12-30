import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { DEPLOY_DEV_COMMANDS } from "./deploy-dev.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workflowsDir = path.join(repoRoot, ".github", "workflows");

function readWorkflow(name) {
  return readFileSync(path.join(workflowsDir, name), "utf8");
}

/** Extracts `options:` items under `on.workflow_dispatch.inputs.step`. */
function extractStepOptions(yamlText) {
  const match = yamlText.match(/\bstep:\n[\s\S]*?\boptions:\n((?:\s+-\s+\S+\n)+)/);
  assert.ok(match, "expected inputs.step.options block in dev-apply.yml");
  return [...match[1].matchAll(/^\s+-\s+(\S+)\s*$/gm)].map((m) => m[1]);
}

/** Splits the `steps:` list of a single-job workflow into raw step blocks. */
function extractJobSteps(yamlText) {
  const stepsIndex = yamlText.indexOf("\n    steps:\n");
  assert.ok(stepsIndex !== -1, "expected `    steps:` section");
  const body = yamlText.slice(stepsIndex + "\n    steps:\n".length);
  const lines = body.split("\n");
  const blocks = [];
  let current = null;
  for (const line of lines) {
    if (/^ {6}- /.test(line)) {
      if (current) blocks.push(current.join("\n"));
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  if (current) blocks.push(current.join("\n"));

  return blocks.map((raw) => {
    const nameMatch = raw.match(/^ {6}- name:\s*(.+)$/m);
    const usesMatch = raw.match(/^ {6}- uses:\s*(.+)$/m);
    const ifMatch = raw.match(/^ {8}if:\s*(.+)$/m);
    return {
      id: (nameMatch?.[1] ?? usesMatch?.[1] ?? "").trim(),
      ifExpr: ifMatch ? ifMatch[1].trim() : null,
      raw,
    };
  });
}

/** Evaluates simple `inputs.step == '...'` / `!= '...'` expressions joined by `&&` or `||`. */
function evalStepIf(ifExpr, step) {
  if (!ifExpr || ifExpr === "always()") return true;
  const evalAtom = (atom) => {
    const m = atom.trim().match(/^inputs\.step\s*(==|!=)\s*'([^']+)'$/);
    assert.ok(m, `unsupported if atom in dev-apply.yml: ${atom}`);
    return m[1] === "==" ? step === m[2] : step !== m[2];
  };
  if (ifExpr.includes("||")) {
    assert.ok(!ifExpr.includes("&&"), `mixed && and || without parens: ${ifExpr}`);
    return ifExpr.split("||").some(evalAtom);
  }
  return ifExpr.split("&&").every(evalAtom);
}

test("legacy deploy-dev.yml workflow is removed and unified dev workflows share dev-infra + deploy-dev concurrency", () => {
  assert.equal(existsSync(path.join(workflowsDir, "deploy-dev.yml")), false);

  const applyYml = readWorkflow("dev-apply.yml");
  const destroyYml = readWorkflow("dev-destroy.yml");

  for (const [name, yml] of [
    ["dev-apply.yml", applyYml],
    ["dev-destroy.yml", destroyYml],
  ]) {
    assert.match(yml, /^\s+environment:\s*dev-infra$/m, `${name} must use environment: dev-infra`);
    assert.match(yml, /^\s+group:\s*deploy-dev$/m, `${name} must share concurrency group deploy-dev`);
  }

  assert.match(destroyYml, /npm run deploy:dev -- teardown/);
  assert.ok(DEPLOY_DEV_COMMANDS.includes("teardown"));
});

test("dev-apply.yml step options align with scripts/deploy-dev.mjs commands", () => {
  const applyYml = readWorkflow("dev-apply.yml");
  const options = extractStepOptions(applyYml);

  assert.deepEqual(options, [
    "all",
    "plan-only",
    "infra-only",
    "app-only",
    "images",
    "control-plane",
    "chart",
    "dns",
    "scenarios",
    "frontend",
    "status",
  ]);

  const terraformOnly = new Set(["plan-only", "infra-only"]);
  for (const option of options) {
    if (terraformOnly.has(option)) continue;
    const mappedCommand = option === "app-only" ? "all" : option;
    assert.ok(
      DEPLOY_DEV_COMMANDS.includes(mappedCommand),
      `workflow step '${option}' maps to '${mappedCommand}', which is missing from scripts/deploy-dev.mjs`,
    );
  }
});

test("dev-apply.yml routes tools, EKS access mutations, and secrets with least privilege per step", () => {
  const applyYml = readWorkflow("dev-apply.yml");
  const options = extractStepOptions(applyYml);
  const steps = extractJobSteps(applyYml);

  const findStep = (needle) => {
    const match = steps.find((s) => (needle.endsWith("@") ? s.id.startsWith(needle) : s.id === needle));
    assert.ok(match, `missing step matching '${needle}' in dev-apply.yml`);
    return match;
  };

  const matchingStepsFor = (stepDef) => options.filter((opt) => evalStepIf(stepDef.ifExpr, opt));

  // Tool setup
  assert.deepEqual(matchingStepsFor(findStep("azure/setup-helm@")), ["all", "app-only", "chart", "dns", "status"]);
  assert.deepEqual(matchingStepsFor(findStep("azure/setup-kubectl@")), ["all", "app-only", "chart", "dns", "status"]);
  assert.deepEqual(matchingStepsFor(findStep("docker/setup-buildx-action@")), ["all", "app-only", "images"]);

  // Terraform config + DEV_ALERT_EMAIL secret scoping
  const fullConfig = findStep("Configure Terraform backend and dev variables");
  const backendOnlyConfig = findStep("Configure Terraform backend (app-only)");
  assert.deepEqual(matchingStepsFor(fullConfig), ["all", "plan-only", "infra-only"]);
  assert.deepEqual(matchingStepsFor(backendOnlyConfig), [
    "app-only",
    "images",
    "control-plane",
    "chart",
    "dns",
    "scenarios",
    "frontend",
    "status",
  ]);
  assert.match(fullConfig.raw, /DEV_ALERT_EMAIL:\s*\$\{\{\s*secrets\.DEV_ALERT_EMAIL\s*\}\}/);
  assert.doesNotMatch(backendOnlyConfig.raw, /DEV_ALERT_EMAIL|secrets\./);

  // Terraform plan & apply
  assert.deepEqual(matchingStepsFor(findStep("Terraform Validate & Plan")), ["all", "plan-only", "infra-only"]);
  assert.deepEqual(matchingStepsFor(findStep("Terraform Apply")), ["all", "infra-only"]);

  // EKS access-entry mutation must NOT run on read-only `status`
  const eksAccess = findStep("Ensure CI role has EKS cluster-admin access");
  assert.deepEqual(matchingStepsFor(eksAccess), ["all", "app-only", "chart", "dns"]);
  assert.match(eksAccess.raw, /terraform -chdir=infra\/aws\/environments\/dev output -json -no-color/);
  assert.match(eksAccess.raw, /auth can-i get pods -n learning-lab/);

  // Runner secrets must ONLY be passed to steps that need them
  const deployWithSecrets = findStep("Deploy application (with runner secret)");
  const deployWithoutSecrets = findStep("Deploy application");
  assert.deepEqual(matchingStepsFor(deployWithSecrets), ["all", "app-only", "control-plane", "chart"]);
  assert.deepEqual(matchingStepsFor(deployWithoutSecrets), ["images", "dns", "scenarios", "frontend", "status"]);
  assert.match(deployWithSecrets.raw, /RUNNER_SHARED_SECRET:\s*\$\{\{\s*secrets\.RUNNER_SHARED_SECRET\s*\}\}/);
  assert.doesNotMatch(deployWithoutSecrets.raw, /RUNNER_SHARED_SECRET|PREVIOUS_RUNNER_SHARED_SECRET|secrets\./);

  // Every app-deploy option runs exactly one deploy step (and Terraform-only options run neither)
  for (const opt of options) {
    const count =
      (evalStepIf(deployWithSecrets.ifExpr, opt) ? 1 : 0) + (evalStepIf(deployWithoutSecrets.ifExpr, opt) ? 1 : 0);
    const expected = opt === "plan-only" || opt === "infra-only" ? 0 : 1;
    assert.equal(count, expected, `step '${opt}' should execute ${expected} deploy step(s), got ${count}`);
  }
});
