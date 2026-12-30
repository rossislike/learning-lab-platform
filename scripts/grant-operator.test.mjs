import assert from "node:assert/strict";
import { access, writeFile } from "node:fs/promises";
import test from "node:test";
import { invokeGrantOperator, parseArgs } from "./grant-operator.mjs";

test("parseArgs parses grant-operator flags and rejects missing values", () => {
  assert.deepEqual(
    parseArgs(["--email", "user@example.com", "--function", "fn-admin", "--region", "us-east-2", "--revoke"]),
    {
      email: "user@example.com",
      functionName: "fn-admin",
      region: "us-east-2",
      revoke: true,
    },
  );
  assert.deepEqual(parseArgs(["--subject", "sub-123"]), {
    subject: "sub-123",
    revoke: false,
  });

  assert.throws(() => parseArgs([]), /Usage:/);
  assert.throws(() => parseArgs(["--email"]), /--email requires a value/);
  assert.throws(() => parseArgs(["--subject"]), /--subject requires a value/);
  assert.throws(() => parseArgs(["--function", "--email", "a@b.com"]), /--function requires a value/);
  assert.throws(() => parseArgs(["--region"]), /--region requires a value/);
  assert.throws(() => parseArgs(["--email", "a@b.com", "--bogus"]), /unknown argument/);
});

test("invokeGrantOperator passes --output json, handles whitespace stdout, reports FunctionError, and cleans up", async () => {
  let capturedArgs = null;
  let capturedOutFile = null;
  const result = await invokeGrantOperator(
    { functionName: "fn-admin", region: "us-east-2", email: "user@example.com", revoke: false },
    async (args) => {
      capturedArgs = args;
      capturedOutFile = args[args.length - 1];
      await writeFile(capturedOutFile, `${JSON.stringify({ ok: true, operator: true })}\n`, "utf8");
      return { stdout: "   \n", stderr: "" };
    },
  );

  assert.equal(result, JSON.stringify({ ok: true, operator: true }));
  const outputIdx = capturedArgs.indexOf("--output");
  assert.ok(outputIdx >= 0);
  assert.equal(capturedArgs[outputIdx + 1], "json");
  await assert.rejects(access(capturedOutFile), { code: "ENOENT" });

  let errOutFile = null;
  await assert.rejects(
    invokeGrantOperator(
      { functionName: "fn-admin", region: "us-east-2", subject: "sub-1", revoke: true },
      async (args) => {
        errOutFile = args[args.length - 1];
        await writeFile(errOutFile, JSON.stringify({ errorMessage: "user not found" }), "utf8");
        return { stdout: JSON.stringify({ FunctionError: "Unhandled" }), stderr: "" };
      },
    ),
    /admin Lambda failed \(Unhandled\):.*user not found/,
  );
  await assert.rejects(access(errOutFile), { code: "ENOENT" });
});
