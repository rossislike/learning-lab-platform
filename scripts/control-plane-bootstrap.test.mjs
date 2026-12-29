import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { inflateRawSync } from "node:zlib";

const zipUrl = new URL("../infra/aws/modules/control-plane/assets/bootstrap.zip", import.meta.url);

/** The entries of a small zip archive, read from its central directory. */
function readZip(zip) {
  const end = zip.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));
  let offset = zip.readUInt32LE(end + 16);
  return Array.from({ length: zip.readUInt16LE(end + 10) }, () => {
    const method = zip.readUInt16LE(offset + 10);
    const size = zip.readUInt32LE(offset + 20);
    const nameLength = zip.readUInt16LE(offset + 28);
    const local = zip.readUInt32LE(offset + 42);
    const name = zip.toString("utf8", offset + 46, offset + 46 + nameLength);
    offset += 46 + nameLength + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(start, start + size);
    return { name, contents: (method === 0 ? data : inflateRawSync(data)).toString("utf8") };
  });
}

test("the Lambda bootstrap package has the module that the `index.handler` setting names", async () => {
  const entries = readZip(await readFile(zipUrl));
  assert.deepEqual(entries.map(({ name }) => name), ["index.mjs"]);
  const { handler } = await import(`data:text/javascript,${encodeURIComponent(entries[0].contents)}`);
  assert.equal((await handler()).statusCode, 503);
});
