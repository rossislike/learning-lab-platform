// Publish scenario bundles for the dev environment (ADR 0007, ADR 0008):
//
//   build the learner bundle of every active v2 scenario (solutions excluded)
//   -> upload bundle + sanitized manifest to the bundles bucket by digest
//   -> invoke the IAM-only admin Lambda (`approveArtifact`) to approve each digest in DynamoDB
//
//   npm run scenarios:publish                 # bucket & admin Lambda from terraform output
//   npm run scenarios:publish -- --dry-run    # build + print, no upload, no approval
//   npm run scenarios:publish -- --scenario first-commit

import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildScenarioBundle, sanitizeBundledManifest, sha256 } from "./scenario-bundle.mjs";
import { loadCatalog, projectRoot } from "./scenario-catalog.mjs";
import { readDevOutputs } from "./dev-outputs.mjs";

function parseArgs(argv) {
  const options = {
    dryRun: false,
    slugs: [],
    bucket: process.env.BUNDLE_S3_BUCKET,
    region: process.env.AWS_REGION,
    adminLambda: process.env.ADMIN_LAMBDA_NAME,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--scenario") options.slugs.push(argv[++index]);
    else if (arg === "--bucket") options.bucket = argv[++index];
    else if (arg === "--region") options.region = argv[++index];
    else if (arg === "--admin-lambda") options.adminLambda = argv[++index];
    else throw new Error(`[scenarios-publish] unknown argument ${arg}`);
  }
  return options;
}

export function run(command, args, { cwd = projectRoot, input, env } = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => reject(new Error(`${command}: ${error.message}`)));
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(`${command} ${args.join(" ")} exited ${code}\n${stderr.trim()}`));
      resolveRun({ stdout, stderr });
    });
    if (input !== undefined) child.stdin.end(input);
  });
}

/** The runtime contract validated for hosted sessions (scenarioArtifactPolicy.ts). */
export function runtimeContractFor(scenario) {
  const { manifest } = scenario;
  return {
    kind: manifest.kind,
    ttlSeconds: manifest.ttlSeconds,
    workspace: manifest.workspace,
    tabs: scenario.tabs,
    ...(manifest.setup ? { setup: manifest.setup } : {}),
    stepCount: scenario.steps.length,
    ...(manifest.kind === "react" ? { react: manifest.react } : {}),
  };
}

/** Everything one approval needs, computed from the scenario directory. */
export async function describeArtifact(scenario) {
  const bundle = await buildScenarioBundle(scenario.scenarioDir, scenario.manifest);
  const sourceManifest = await readFile(resolve(scenario.scenarioDir, "manifest.json"));
  const manifestJson = `${JSON.stringify(sanitizeBundledManifest(JSON.parse(sourceManifest.toString("utf8"))), null, 2)}\n`;
  const manifestSha256 = sha256(manifestJson);
  return {
    slug: scenario.manifest.slug,
    bundle,
    manifestJson,
    approval: {
      environment: "dev",
      slug: scenario.manifest.slug,
      artifactKey: bundle.key,
      artifactSha256: bundle.sha256,
      artifactSizeBytes: bundle.sizeBytes,
      manifestKey: `scenarios/${scenario.manifest.slug}/manifests/sha256/${manifestSha256}.json`,
      manifestSha256,
      sourceManifestSha256: sha256(sourceManifest),
      runtime: runtimeContractFor(scenario),
      schemaVersion: 2,
    },
  };
}

async function objectExists(bucket, key, region) {
  try {
    await run("aws", ["s3api", "head-object", "--bucket", bucket, "--key", key, "--region", region]);
    return true;
  } catch (error) {
    if (/\((404|403)\)|Not Found|Forbidden/.test(error.message)) return false;
    throw error;
  }
}

const stagingRoot = resolve(projectRoot, "build/publish");

async function putObject(bucket, key, region, body, contentType) {
  if (await objectExists(bucket, key, region)) return "exists";
  await mkdir(stagingRoot, { recursive: true });
  const file = resolve(stagingRoot, basename(key));
  await writeFile(file, body);
  await run("aws", [
    "s3api", "put-object",
    "--bucket", bucket,
    "--key", key,
    "--region", region,
    "--content-type", contentType,
    "--body", file,
    "--checksum-algorithm", "SHA256",
  ]);
  return "uploaded";
}

export async function approveViaAdminLambda(adminLambda, region, approval, exec = run) {
  const dir = await mkdtemp(join(tmpdir(), "llp-approve-"));
  const outFile = join(dir, "response.json");
  try {
    const { stdout } = await exec("aws", [
      "lambda", "invoke",
      "--function-name", adminLambda,
      "--region", region,
      "--cli-binary-format", "raw-in-base64-out",
      "--payload", JSON.stringify({ action: "approveArtifact", args: approval }),
      "--output", "json",
      outFile,
    ]);
    const meta = JSON.parse((stdout ?? "").trim() || "{}");
    const responseText = await readFile(outFile, "utf8");
    if (meta.FunctionError) {
      throw new Error(`admin Lambda approveArtifact failed: ${responseText}`);
    }
    const parsed = JSON.parse(responseText || "{}");
    return parsed.approvalId ?? responseText.trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function main(argv) {
  const options = parseArgs(argv);
  const { scenarios } = await loadCatalog();
  const selected = scenarios.filter(
    (scenario) =>
      scenario.manifest.status === "active" &&
      (options.slugs.length === 0 || options.slugs.includes(scenario.manifest.slug)),
  );
  if (selected.length === 0) throw new Error("[scenarios-publish] no active scenarios selected");
  for (const slug of options.slugs) {
    if (!selected.some((scenario) => scenario.manifest.slug === slug)) {
      throw new Error(`[scenarios-publish] unknown or inactive scenario ${slug}`);
    }
  }

  let bucket = options.bucket;
  let region = options.region;
  let adminLambda = options.adminLambda;
  if (!options.dryRun && (!bucket || !region || !adminLambda)) {
    const outputs = await readDevOutputs();
    bucket ??= outputs.bundles_bucket;
    region ??= outputs.aws_region;
    adminLambda ??= outputs.admin_lambda_name;
  }

  const artifacts = [];
  for (const scenario of selected) artifacts.push(await describeArtifact(scenario));

  for (const artifact of artifacts) {
    const { approval, bundle } = artifact;
    if (options.dryRun) {
      console.log(
        `[scenarios-publish] ${approval.slug}: bundle ${bundle.sha256.slice(0, 12)} (${bundle.sizeBytes} B, ${bundle.entryPaths.length} entries), manifest ${approval.manifestSha256.slice(0, 12)}`,
      );
      continue;
    }
    const bundleResult = await putObject(bucket, approval.artifactKey, region, bundle.tar, "application/vnd.learning-lab.scenario.tar");
    const manifestResult = await putObject(bucket, approval.manifestKey, region, Buffer.from(artifact.manifestJson, "utf8"), "application/json");
    const approvalId = await approveViaAdminLambda(adminLambda, region, approval);
    console.log(
      `[scenarios-publish] ${approval.slug}: bundle ${bundle.sha256.slice(0, 12)} ${bundleResult}, manifest ${manifestResult}, approval ${approvalId}`,
    );
  }
  console.log(
    `[scenarios-publish] ${options.dryRun ? "dry run: " : ""}${artifacts.length} scenario(s)${options.dryRun ? "" : ` published to s3://${bucket}`}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message ?? error);
    process.exitCode = 1;
  });
}
