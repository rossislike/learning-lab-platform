// Bundles all 4 AWS Lambda handlers (`api`, `sweep`, `streamPublisher`, `admin`)
// with esbuild into `build/lambdas/<name>/index.mjs` and zips them to
// `build/lambdas/<name>.zip` for Terraform and `scripts/deploy-dev.mjs`.

import { spawn } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { projectRoot } from "./scenario-catalog.mjs";

const LAMBDAS = [
  { name: "api", entry: "control-plane/adapters/lambda/api.ts" },
  { name: "sweep", entry: "control-plane/adapters/lambda/sweep.ts" },
  { name: "streamPublisher", entry: "control-plane/adapters/lambda/streamPublisher.ts" },
  { name: "admin", entry: "control-plane/adapters/lambda/admin.ts" },
];

const OUT_DIR = resolve(projectRoot, "build/lambdas");

function runZip(dir, zipPath) {
  return new Promise((resolveZip, reject) => {
    const child = spawn("zip", ["-q", "-j", "-X", zipPath, resolve(dir, "index.mjs")], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => reject(new Error(`zip failed: ${error.message}`)));
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`zip exited ${code}: ${stderr}`));
      else resolveZip();
    });
  });
}

export async function buildControlPlaneLambdas({ zip = true } = {}) {
  await rm(OUT_DIR, { recursive: true, force: true });
  await mkdir(OUT_DIR, { recursive: true });

  const outputs = {};
  for (const fn of LAMBDAS) {
    const fnDir = resolve(OUT_DIR, fn.name);
    await mkdir(fnDir, { recursive: true });
    const outfile = resolve(fnDir, "index.mjs");
    await build({
      entryPoints: [resolve(projectRoot, fn.entry)],
      outfile,
      bundle: true,
      platform: "node",
      target: "node22",
      format: "esm",
      minify: true,
      banner: {
        js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
      },
      external: [],
    });
    const zipPath = resolve(OUT_DIR, `${fn.name}.zip`);
    if (zip) await runZip(fnDir, zipPath);
    outputs[fn.name] = { outfile, zipPath };
    console.log(`[control-plane:build] built ${fn.name} → ${zip ? `build/lambdas/${fn.name}.zip` : `build/lambdas/${fn.name}/index.mjs`}`);
  }
  return outputs;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  buildControlPlaneLambdas({ zip: !process.argv.includes("--no-zip") }).catch((error) => {
    console.error(error.message ?? error);
    process.exitCode = 1;
  });
}
