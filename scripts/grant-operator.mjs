// Operator CLI: invokes the IAM-only admin Lambda to grant or revoke the
// `operator` role for a Cognito user who has signed in at least once.
//
// Usage:
//   npm run operator:grant -- --email you@example.com
//   npm run operator:grant -- --subject <cognito-sub>
//   npm run operator:grant -- --email you@example.com --revoke
//   npm run operator:grant -- --function <lambda-name> --region <aws-region> --email you@example.com

import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { readDevOutputs } from "./dev-outputs.mjs";
import { readFlagValue } from "./sandbox-name.mjs";

export function parseArgs(argv) {
  const args = { revoke: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--email") {
      args.email = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg === "--subject") {
      args.subject = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg === "--revoke") {
      args.revoke = true;
    } else if (arg === "--function") {
      args.functionName = readFlagValue(argv, i, arg);
      i += 1;
    } else if (arg === "--region") {
      args.region = readFlagValue(argv, i, arg);
      i += 1;
    } else {
      throw new Error(`[operator-grant] unknown argument: ${arg}`);
    }
  }
  if (!args.email && !args.subject) {
    throw new Error("Usage: npm run operator:grant -- --email <email> | --subject <cognito-sub> [--revoke]");
  }
  return args;
}

function runAws(args) {
  return new Promise((resolveRun, reject) => {
    const child = spawn("aws", args, {
      env: { ...process.env, AWS_PAGER: "", AWS_CLI_AUTO_PROMPT: "off" },
      stdio: ["ignore", "pipe", "pipe"],
    });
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

export async function invokeGrantOperator({ functionName, region, email, subject, revoke = false }, exec = runAws) {
  const payload = JSON.stringify({
    action: "grantOperator",
    args: {
      ...(email ? { email } : {}),
      ...(subject ? { subject } : {}),
      ...(revoke ? { revoke: true } : {}),
    },
  });

  const dir = await mkdtemp(join(tmpdir(), "llp-grant-"));
  const outFile = join(dir, "response.json");
  try {
    const { stdout } = await exec([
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
      "--output",
      "json",
      outFile,
    ]);
    const meta = JSON.parse((stdout ?? "").trim() || "{}");
    const responseText = await readFile(outFile, "utf8");
    if (meta.FunctionError) {
      throw new Error(`admin Lambda failed (${meta.FunctionError}): ${responseText}`);
    }
    return responseText.trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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

  const responseText = await invokeGrantOperator({
    functionName,
    region,
    email: opts.email,
    subject: opts.subject,
    revoke: opts.revoke,
  });
  console.log(`[operator-grant] ${responseText}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message ?? error);
    process.exitCode = 1;
  });
}
