import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// The handler runs in the APPSYNC_JS runtime; only its `util` import is missing here.
const source = await readFile(new URL("./appsyncChannelHandler.js", import.meta.url), "utf8");
const stub = 'const util = { unauthorized() { throw new Error("Unauthorized"); } };';
const runnable = source.replace(/^import \{ util \} from "@aws-appsync\/utils";$/m, stub);
assert.notEqual(runnable, source, "the util import was replaced");
const { onPublish, onSubscribe } = await import(`data:text/javascript,${encodeURIComponent(runnable)}`);

const subscribe = (path, identity) => onSubscribe({ info: { channel: { path } }, identity });

test("learners subscribe to their own channels and the public ones only", () => {
  const ada = { sub: "ada" };
  for (const channel of ["/default/owner/ada/sessions", "/default/owner/ada/steps", "/default/public/runners", "/default/public/catalog"]) {
    assert.doesNotThrow(() => subscribe(channel, ada), channel);
  }
  for (const channel of [
    "/default/owner/bob/sessions",
    "/default/owner/bob/steps",
    "/default/sessions/s1/steps",
    "/default/sessions/*/steps",
    "/default/owner/*",
    "/default/*",
    "/default/operators/sessions",
  ]) {
    assert.throws(() => subscribe(channel, ada), /Unauthorized/, channel);
  }
  assert.throws(() => subscribe("/default/public/catalog", null), /Unauthorized/);
});

test("the all-sessions channel needs the operators group", () => {
  assert.doesNotThrow(() => subscribe("/default/operators/sessions", { sub: "op", groups: ["operators"] }));
});

test("only an IAM identity publishes", () => {
  assert.deepEqual(onPublish({ identity: { accountId: "111122223333" }, events: [1] }), [1]);
  assert.throws(() => onPublish({ identity: { sub: "ada" }, events: [1] }), /Unauthorized/);
});
