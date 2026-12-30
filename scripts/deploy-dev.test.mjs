import assert from "node:assert/strict";
import { access, readFile, stat, writeFile } from "node:fs/promises";
import test from "node:test";
import {
  DEPLOY_DEV_COMMANDS,
  assertClusterAccess,
  buildxCacheArgs,
  normalizeImageTag,
  putRunnerSecret,
  redactSecrets,
  seedCatalogViaAdminLambda,
} from "./deploy-dev.mjs";

test("redactSecrets removes every occurrence of each secret and ignores empty ones", () => {
  const message = "npx convex env set RUNNER_SHARED_SECRET s3cr,et\\x --prod exited 1\nbad value s3cr,et\\x";
  assert.equal(redactSecrets(message, ["s3cr,et\\x", "", undefined]), "npx convex env set RUNNER_SHARED_SECRET *** --prod exited 1\nbad value ***");
  assert.equal(redactSecrets("nothing to hide", []), "nothing to hide");
});

test("IMAGE_TAG: a full commit SHA is shortened to 12, other tags pass, invalid ones fail", () => {
  assert.equal(normalizeImageTag("0123456789abcdef0123456789abcdef01234567"), "0123456789ab");
  assert.equal(normalizeImageTag("0123456789ab"), "0123456789ab");
  assert.equal(normalizeImageTag("v1.2.3-rc_1"), "v1.2.3-rc_1");
  assert.throws(() => normalizeImageTag("bad tag"), /not a valid image tag/);
  assert.throws(() => normalizeImageTag("-x"), /not a valid image tag/);
});

test("BUILDX_CACHE: off when unset, gha caches get a per-image scope", () => {
  assert.deepEqual(buildxCacheArgs(undefined, "platform"), []);
  assert.deepEqual(buildxCacheArgs("type=gha", "platform"), ["--cache-from", "type=gha,scope=platform", "--cache-to", "type=gha,scope=platform,mode=max"]);
  assert.deepEqual(buildxCacheArgs("type=gha,scope=x", "platform"), ["--cache-from", "type=gha,scope=x", "--cache-to", "type=gha,scope=x,mode=max"]);
  assert.deepEqual(buildxCacheArgs("type=registry,ref=r/c", "platform"), ["--cache-from", "type=registry,ref=r/c", "--cache-to", "type=registry,ref=r/c,mode=max"]);
});

test("the runner secret reaches the AWS CLI through a private file that is removed again, also on failure", async () => {
  const config = {
    outputs: { runner_secret_arn: "arn:test", aws_region: "us-east-2" },
    runnerSecret: "new-s3cret",
    previousRunnerSecret: "old-s3cret",
  };
  for (const fails of [false, true]) {
    let file;
    const exec = async (command, args) => {
      assert.doesNotMatch([command, ...args].join(" "), /s3cret/);
      file = args[args.indexOf("--secret-string") + 1].replace(/^file:\/\//, "");
      assert.equal((await stat(file)).mode & 0o777, 0o600);
      assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {
        runnerSharedSecret: "new-s3cret",
        previousRunnerSharedSecret: "old-s3cret",
      });
      if (fails) throw new Error("aws failed");
    };
    if (fails) await assert.rejects(putRunnerSecret(config, exec), /aws failed/);
    else await putRunnerSecret(config, exec);
    await assert.rejects(access(file), { code: "ENOENT" });
  }
});

test("seedCatalogViaAdminLambda requests --output json, handles blank metadata, and surfaces FunctionError", async () => {
  const config = { outputs: { admin_lambda_name: "llp-admin", aws_region: "us-east-2" } };
  const calls = [];
  const execOk = async (command, args) => {
    calls.push([command, ...args]);
    const outFile = args[args.length - 1];
    await writeFile(outFile, JSON.stringify({ seeded: 3 }));
    return { stdout: "   \n" };
  };
  const result = await seedCatalogViaAdminLambda(config, execOk);
  assert.equal(result, '{"seeded":3}');
  assert.equal(calls.length, 1);
  const idx = calls[0].indexOf("--output");
  assert.ok(idx > 0 && calls[0][idx + 1] === "json", "must pass --output json to aws lambda invoke");

  const execErr = async (_command, args) => {
    const outFile = args[args.length - 1];
    await writeFile(outFile, '{"errorMessage":"boom"}');
    return { stdout: JSON.stringify({ StatusCode: 200, FunctionError: "Unhandled" }) };
  };
  await assert.rejects(seedCatalogViaAdminLambda(config, execErr), /seedCatalog failed: \{"errorMessage":"boom"\}/);
});

test("assertClusterAccess passes on authorized 'yes' and fails clearly on unauthorized or auth errors", async () => {
  const config = { outputs: { cluster_name: "learning-lab-dev" } };
  await assertClusterAccess(config, async (command, args) => {
    assert.equal(command, "kubectl");
    assert.deepEqual(args, ["--context", "learning-lab-dev", "auth", "can-i", "get", "pods", "-n", "learning-lab"]);
    return { code: 0, stdout: "yes\n", stderr: "" };
  });

  await assert.rejects(
    assertClusterAccess(config, async () => ({ code: 1, stdout: "no\n", stderr: "" })),
    /cannot access EKS cluster learning-lab-dev: no/,
  );

  await assert.rejects(
    assertClusterAccess(config, async () => ({
      code: 1,
      stdout: "",
      stderr: "error: You must be logged in to the server (Unauthorized)",
    })),
    /cannot access EKS cluster learning-lab-dev:.*Unauthorized/,
  );

  assert.ok(DEPLOY_DEV_COMMANDS.includes("all"));
  assert.ok(DEPLOY_DEV_COMMANDS.includes("teardown"));
});
