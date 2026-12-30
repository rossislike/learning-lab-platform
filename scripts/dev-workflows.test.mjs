import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

test("dev destroy checks state without logging its contents", async (t) => {
  const step = extractWorkflowSteps(readWorkflow("dev-destroy.yml")).find((raw) => /^ {8}id: state$/m.test(raw));
  const runBlock = step?.match(/^ {8}run: \|\n((?: {10}[^\n]*(?:\n|$)|\n)+)/m);
  assert.ok(runBlock, "expected the dev destroy state check script");
  const script = runBlock[1].replace(/^ {10}/gm, "");
  const tempDir = mkdtempSync(path.join(tmpdir(), "dev-destroy-state-"));
  t.after(() => rmSync(tempDir, { recursive: true, force: true }));
  const outputFile = path.join(tempDir, "github-output");

  // Only the state-check step runs. Terraform reads synthetic state from the test.
  const mockTerraform = `
    terraform() {
      case "$2 $3" in
        "init -input=false") return 0 ;;
        "state pull") cat; return "$STATE_PULL_EXIT" ;;
        *) return 99 ;;
      esac
    }
  `;
  const secret = "synthetic-state-secret";
  // Exceed both Linux's per-argument limit and macOS's total argument limit.
  const largeState = JSON.stringify({
    resources: [{ instances: [{ attributes: { secret, value: "x".repeat(2 * 1024 * 1024) } }] }, {}],
  });
  const truncatedState = `{"resources":[{"secret":"${secret}`;
  const parseError = "Could not parse Dev Terraform state.\n";
  const cases = [
    { name: "large state", input: largeState, output: "empty=false\n", stdout: "Found 2 resource(s) in dev state.\n" },
    { name: "empty resource list", input: '{"resources":[]}', output: "empty=true\n" },
    { name: "no state yet", input: "", output: "empty=true\n" },
    { name: "failed pull with no output", input: "", pullStatus: 42, status: 42 },
    { name: "failed pull with valid state", input: '{"resources":[]}', pullStatus: 42, status: 42 },
    { name: "failed pull with truncated state", input: truncatedState, pullStatus: 42, status: 1, stderr: parseError },
    { name: "successful pull with invalid JSON", input: truncatedState, status: 1, stderr: parseError },
    { name: "array instead of a state object", input: "[]", status: 1, stderr: parseError },
    { name: "scalar instead of a state object", input: "123", status: 1, stderr: parseError },
    { name: "invalid resource list", input: '{"resources":"invalid"}', status: 1, stderr: parseError },
  ];

  for (const { name, input, pullStatus = 0, status = 0, output = "", stdout, stderr } of cases) {
    await t.test(name, () => {
      writeFileSync(outputFile, "");
      const result = spawnSync("bash", ["-e", "-c", `${mockTerraform}\n${script}`], {
        input,
        encoding: "utf8",
        env: { PATH: process.env.PATH, GITHUB_OUTPUT: outputFile, STATE_PULL_EXIT: String(pullStatus) },
      });
      assert.ifError(result.error);
      assert.equal(result.status, status);
      assert.equal(readFileSync(outputFile, "utf8"), output);
      assert.ok(!result.stdout.includes(secret), "state appeared in stdout");
      assert.ok(!result.stderr.includes(secret), "state appeared in stderr");
      if (stdout !== undefined) assert.equal(result.stdout, stdout);
      if (stderr !== undefined) assert.equal(result.stderr, stderr);
    });
  }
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

function extractTfVariableDefault(relPath, varName) {
  const text = readFileSync(path.join(repoRoot, relPath), "utf8");
  const escapedVar = varName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const blockRe = new RegExp(`^variable\\s+"${escapedVar}"\\s*\\{\\r?\\n([\\s\\S]*?)^\\}`, "m");
  const blockMatch = text.match(blockRe);
  assert.ok(blockMatch, `expected variable "${varName}" block in ${relPath}`);
  const defaultMatch = blockMatch[1].match(/^\s*default\s*=\s*"([^"]+)"(?:\s*(?:#|\/\/).*)?$/m);
  assert.ok(defaultMatch, `expected string default for variable "${varName}" in ${relPath}`);
  return defaultMatch[1];
}

/** Extracts all raw step blocks across every job in a workflow file. */
function extractWorkflowSteps(yamlText) {
  const lines = yamlText.split(/\r?\n/);
  const blocks = [];
  let inSteps = false;
  let current = null;

  for (const line of lines) {
    if (/^ {4}steps:\s*(?:#.*)?$/.test(line)) {
      if (current) {
        blocks.push(current.join("\n"));
        current = null;
      }
      inSteps = true;
      continue;
    }
    if (!inSteps) continue;

    if (/^ {6}- /.test(line)) {
      if (current) blocks.push(current.join("\n"));
      current = [line];
    } else if (/^\s*(?:#.*)?$/.test(line)) {
      if (current) current.push(line);
    } else if (!/^ {6}/.test(line)) {
      if (current) {
        blocks.push(current.join("\n"));
        current = null;
      }
      inSteps = false;
    } else if (current) {
      current.push(line);
    }
  }
  if (current) blocks.push(current.join("\n"));
  return blocks;
}

function parseYamlScalar(rawValue) {
  const trimmed = rawValue.trim();
  const doubleQuoted = trimmed.match(/^"([^"]+)"(?:\s*#.*)?$/);
  if (doubleQuoted) return doubleQuoted[1];
  const singleQuoted = trimmed.match(/^'([^']+)'(?:\s*#.*)?$/);
  if (singleQuoted) return singleQuoted[1];
  const unquoted = trimmed.match(/^([^\s#]+)(?:\s*#.*)?$/);
  return unquoted ? unquoted[1] : null;
}

function extractStepWithValue(stepRaw, inputName) {
  const lines = stepRaw.split(/\r?\n/);
  const escapedInput = inputName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const keyRe = new RegExp(`^${escapedInput}:\\s*(.+)$`);
  let inWith = false;
  let withIndent = null;

  for (const line of lines) {
    if (!inWith) {
      if (/^(?: {6}- | {8})with:\s*(?:#.*)?$/.test(line)) {
        inWith = true;
      }
      continue;
    }
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    const indentMatch = line.match(/^( +)/);
    const indent = indentMatch ? indentMatch[1].length : 0;
    if (indent <= 8) break;
    if (withIndent === null) withIndent = indent;
    if (indent === withIndent) {
      const keyMatch = line.slice(withIndent).match(keyRe);
      if (keyMatch) return parseYamlScalar(keyMatch[1]);
    }
  }
  return null;
}

function extractActionVersion(yamlText, actionPrefix, workflowName) {
  const steps = extractWorkflowSteps(yamlText);
  const matchingSteps = steps.filter((stepRaw) => {
    const usesMatch = stepRaw.match(/^(?: {6}- | {8})uses:\s*(.+)$/m);
    if (!usesMatch) return false;
    const usesValue = parseYamlScalar(usesMatch[1]);
    return usesValue !== null && usesValue.startsWith(actionPrefix);
  });
  assert.equal(matchingSteps.length, 1, `expected exactly one step using ${actionPrefix} in ${workflowName}`);
  const version = extractStepWithValue(matchingSteps[0], "version");
  assert.ok(version, `expected pinned with.version for ${actionPrefix} in ${workflowName}`);
  return version;
}

function parseMajorMinor(version, label) {
  const match = version.match(/^v?(\d+)\.(\d+)(?:\.\d+)?$/);
  assert.ok(match, `expected semver/minor version for ${label}, got ${version}`);
  return [Number(match[1]), Number(match[2])];
}

function isVersionAtLeast([major, minor], [minMajor, minMinor]) {
  return major > minMajor || (major === minMajor && minor >= minMinor);
}

test("EKS kubernetes_version defaults and CI kubectl/helm pins stay aligned on a supported baseline", () => {
  const moduleVersion = extractTfVariableDefault("infra/aws/modules/eks-platform/variables.tf", "kubernetes_version");
  const devVersion = extractTfVariableDefault("infra/aws/environments/dev/variables.tf", "kubernetes_version");

  assert.match(moduleVersion, /^\d+\.\d+$/, `unexpected module kubernetes_version: ${moduleVersion}`);
  assert.equal(devVersion, moduleVersion, "environments/dev kubernetes_version default must match modules/eks-platform");
  assert.ok(
    isVersionAtLeast(parseMajorMinor(moduleVersion, "EKS kubernetes_version"), [1, 37]),
    `EKS kubernetes_version (${moduleVersion}) must be >= 1.37`,
  );

  const clusterTf = readFileSync(path.join(repoRoot, "infra/aws/modules/eks-platform/cluster.tf"), "utf8");
  const clusterBlock = clusterTf.match(/^resource\s+"aws_eks_cluster"\s+"this"\s*\{\r?\n([\s\S]*?)^\}/m);
  assert.ok(clusterBlock, 'expected resource "aws_eks_cluster" "this" block in infra/aws/modules/eks-platform/cluster.tf');
  const upgradePolicy = clusterBlock[1].match(/^\s*upgrade_policy\s*\{\r?\n([\s\S]*?)^\s*\}/m);
  assert.ok(upgradePolicy, "expected upgrade_policy block on aws_eks_cluster.this");
  assert.match(
    upgradePolicy[1],
    /^\s*support_type\s*=\s*"STANDARD"(?:\s*(?:#|\/\/).*)?$/m,
    'EKS cluster upgrade_policy must keep support_type = "STANDARD"',
  );

  const ciYml = readWorkflow("ci.yml");
  const applyYml = readWorkflow("dev-apply.yml");
  const destroyYml = readWorkflow("dev-destroy.yml");

  const applyKubectl = extractActionVersion(applyYml, "azure/setup-kubectl@", "dev-apply.yml");
  const destroyKubectl = extractActionVersion(destroyYml, "azure/setup-kubectl@", "dev-destroy.yml");
  assert.equal(destroyKubectl, applyKubectl, "dev-apply.yml and dev-destroy.yml must pin the same kubectl version");
  assert.match(applyKubectl, /^v\d+\.\d+\.\d+$/, `expected semver kubectl pin, got ${applyKubectl}`);
  const kubectlMinor = applyKubectl.slice(1).split(".").slice(0, 2).join(".");
  assert.equal(
    kubectlMinor,
    moduleVersion,
    `CI kubectl minor (${kubectlMinor}) must match EKS kubernetes_version (${moduleVersion})`,
  );

  const ciHelm = extractActionVersion(ciYml, "azure/setup-helm@", "ci.yml");
  const applyHelm = extractActionVersion(applyYml, "azure/setup-helm@", "dev-apply.yml");
  const destroyHelm = extractActionVersion(destroyYml, "azure/setup-helm@", "dev-destroy.yml");
  assert.match(ciHelm, /^v\d+\.\d+\.\d+$/, `expected semver helm pin, got ${ciHelm}`);
  assert.ok(
    isVersionAtLeast(parseMajorMinor(ciHelm, "CI Helm pin"), [3, 22]),
    `CI Helm pin (${ciHelm}) must be >= v3.22.0 (or v4+) for Kubernetes 1.37+ compatibility`,
  );
  assert.equal(applyHelm, ciHelm, "dev-apply.yml must pin the same Helm version as ci.yml");
  assert.equal(destroyHelm, ciHelm, "dev-destroy.yml must pin the same Helm version as ci.yml");
});
