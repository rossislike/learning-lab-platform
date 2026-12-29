// Operator CLI: invokes the IAM-only admin Lambda to grant or revoke the
// `operator` role for a Cognito user who has signed in at least once.
//
// Usage:
//   npm run operator:grant -- --email you@example.com
//   npm run operator:grant -- --subject <cognito-sub>
//   npm run operator:grant -- --email you@example.com --revoke

import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDevOutputs } from "./dev-outputs.mjs";

function parseArgs(argv) {
  const args = { revoke: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--email") args.email = argv[++i];
    else if (argv[i] === "--subject") args.subject = argv[++i];
    else if (argv[i] === "--revoke") args.revoke = true;
    else if (argv[i] === "--function") args.functionName = argv[++i];
    else if (argv[i] === "--region") args.region = argv[++i];
    else throw new Error(`[operator-grant] unknown argument: ${argv[i]}`);
  }
  if (!args.email && !args.subject) {
    throw new Error("Usage: npm run operator:grant -- --email <email> | --subject <cognito-sub> [--revoke]");
  }
  return args;
}

function runAws(args) {
  return new Promise((resolveRun, reject) => {
    const child = spawn("aws", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => reject(error));
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`aws ${args.join(" ")} exited ${code}\n${stderr.trim()}`));
      else resolveRun({ stdout, stderr });
    });
  });
}

async function main(argv) {
  const opts = parseArgs(argv);
  let functionName = opts.functionName ?? process.env.ADMIN_LAMBDA_NAME;
  let region = opts.region ?? process.env.AWS_REGION;
  if (!functionName || !region) {
    const outputs = await readDevOutputs();
    functionName ??= outputs.admin_lambda_name;
    region ??= outputs.aws_region;
  }
  if (!functionName) throw new Error("admin_lambda_name not found in terraform outputs or ADMIN_LAMBDA_NAME");

  const payload = JSON.stringify({
    action: "grantOperator",
    args: {
      ...(opts.email ? { email: opts.email } : {}),
      ...(opts.subject ? { subject: opts.subject } : {}),
      ...(opts.revoke ? { revoke: true } : {}),
    },
  });

  const dir = await mkdtemp(join(tmpdir(), "llp-grant-"));
  const outFile = join(dir, "response.json");
  try {
    const { stdout } = await runAws([
      "lambda",
      "invoke",
      "--function-name",
      functionName,
      "--region",
      region,
      "--cli-binary-format",
      "raw-in-base64-out",
      "--payload",
      payload,
      outFile,
    ]);
    const meta = JSON.parse(stdout || "{}");
    const responseText = await readFile(outFile, "utf8");
    if (meta.FunctionError) {
      throw new Error(`admin Lambda failed (${meta.FunctionError}): ${responseText}`);
    }
    console.log(`[operator-grant] ${responseText.trim()}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message ?? error);
  process.exitCode = 1;
});
