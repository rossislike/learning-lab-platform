import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, mkdir, readFile, rm, stat, symlink, truncate, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import test from "node:test"
import { buildScenarioBundle, listTarEntries, readTarEntries } from "./scenario-bundle.mjs"

const manifest = {
  slug: "demo",
  steps: [{ title: "x", verify: "scripts/step1-verify.sh", solve: "scripts/step1-solve.sh" }],
}

// Digest of the bundle of the fixture below. Bundles are stored and approved
// under their digest, so a change here means publishing every scenario again.
const FIXTURE_SHA256 = "899eb0ad579a5e158aa2b8ac6a5e420b8aff3be1ed3616121b82b7b41f0aa48d"

async function fixture(extra = async () => {}) {
  const dir = await mkdtemp(resolve(tmpdir(), "llp-bundle-"))
  await mkdir(resolve(dir, "scripts"))
  await mkdir(resolve(dir, "solution/src"), { recursive: true })
  await mkdir(resolve(dir, "workspace/node_modules/x"), { recursive: true })
  await writeFile(resolve(dir, "manifest.json"), JSON.stringify(manifest))
  await writeFile(resolve(dir, "intro.md"), "# hi\n")
  await writeFile(resolve(dir, "scripts/step1-verify.sh"), "exit 1\n", { mode: 0o755 })
  await writeFile(resolve(dir, "scripts/step1-solve.sh"), "echo secret\n", { mode: 0o755 })
  await writeFile(resolve(dir, "solution/src/App.jsx"), "secret\n")
  await mkdir(resolve(dir, "workspace/src/solution"), { recursive: true })
  await writeFile(resolve(dir, "workspace/src/solution/index.js"), "learner code\n")
  await writeFile(resolve(dir, "workspace/package.json"), "{}\n")
  await writeFile(resolve(dir, "workspace/node_modules/x/index.js"), "junk\n")
  await mkdir(resolve(dir, "workspace/dist"))
  await writeFile(resolve(dir, "workspace/dist/index.js"), "junk\n")
  await writeFile(resolve(dir, "workspace/.vitest-report.json"), "junk")
  await mkdir(resolve(dir, ".git"))
  await writeFile(resolve(dir, ".git/HEAD"), "junk")
  await writeFile(resolve(dir, ".DS_Store"), "junk")
  await extra(dir)
  return dir
}

test("bundles exclude solutions, solve scripts, build output, and junk; the format is pinned", async () => {
  const dir = await fixture()
  try {
    const bundle = await buildScenarioBundle(dir, manifest)
    assert.equal(bundle.key, `scenarios/demo/bundles/sha256/${bundle.sha256}.tar`)
    const entries = listTarEntries(bundle.tar)
    assert.deepEqual(entries, [
      "intro.md",
      "manifest.json",
      "scripts/",
      "scripts/step1-verify.sh",
      "workspace/",
      "workspace/package.json",
      "workspace/src/",
      "workspace/src/solution/",
      "workspace/src/solution/index.js",
    ])
    assert.equal(bundle.sizeBytes, 8192)
    assert.equal(bundle.sha256, FIXTURE_SHA256)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("the bundled manifest drops steps[].solve and keeps everything else", async () => {
  const dir = await fixture()
  try {
    const bundle = await buildScenarioBundle(dir, manifest)
    const entry = readTarEntries(bundle.tar).find((item) => item.path === "manifest.json")
    const bundled = JSON.parse(entry.contents.toString("utf8"))
    assert.deepEqual(bundled, { slug: "demo", steps: [{ title: "x", verify: "scripts/step1-verify.sh" }] })
    assert.ok(!JSON.stringify(bundled).includes("solve"))
    const intro = readTarEntries(bundle.tar).find((item) => item.path === "intro.md")
    assert.equal(intro.contents.toString("utf8"), "# hi\n")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("bundles refuse symbolic links", async () => {
  const dir = await fixture(async (root) => {
    await symlink("/etc/passwd", resolve(root, "link"))
  })
  try {
    await assert.rejects(buildScenarioBundle(dir, manifest), /symbolic links/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("entries are sorted by code unit, not by the rules of a language", async () => {
  const dir = await fixture(async (root) => {
    await writeFile(resolve(root, "Zebra.md"), "z\n")
  })
  try {
    const { entryPaths } = await buildScenarioBundle(dir, manifest)
    assert.deepEqual(entryPaths.slice(0, 2), ["Zebra.md", "intro.md"])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("bundles may reach the size and entry limits but not exceed them", async () => {
  const dir = await fixture()
  try {
    await buildScenarioBundle(dir, manifest, { maxBytes: 8192, maxEntries: 9 })
    await assert.rejects(buildScenarioBundle(dir, manifest, { maxBytes: 8191 }), /exceeds 8191 bytes/)
    await assert.rejects(buildScenarioBundle(dir, manifest, { maxEntries: 8 }), /exceeds 8 entries/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("paths may be 99 bytes long, not 100", async () => {
  const dir = await fixture((root) => writeFile(resolve(root, "f".repeat(99)), ""))
  try {
    assert.ok((await buildScenarioBundle(dir, manifest)).entryPaths.includes("f".repeat(99)))
    await writeFile(resolve(dir, "f".repeat(100)), "")
    await assert.rejects(buildScenarioBundle(dir, manifest), /exceeds the portable tar limit/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("the size limit stops the walk, by default at 64 MiB", async () => {
  // The symbolic link comes after the big file, so it is never reached.
  const dir = await fixture(async (root) => {
    await writeFile(resolve(root, "big"), "")
    await truncate(resolve(root, "big"), 64 * 1024 * 1024)
    await symlink("big", resolve(root, "link"))
  })
  try {
    await assert.rejects(buildScenarioBundle(dir, manifest), /exceeds 67108864 bytes/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("the size limit counts the manifest as bundled, not as on disk", async () => {
  // Fits one tar block as written here, but needs two once it is indented.
  const compact = { slug: "demo", summary: "x".repeat(470), steps: [] }
  const dir = await fixture((root) => writeFile(resolve(root, "manifest.json"), JSON.stringify(compact)))
  try {
    const { sizeBytes } = await buildScenarioBundle(dir, compact)
    await assert.rejects(buildScenarioBundle(dir, compact, { maxBytes: sizeBytes - 1 }), /exceeds \d+ bytes/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("bundles unpack with tar, keeping contents and the executable bit", async () => {
  const dir = await fixture()
  try {
    const { tar } = await buildScenarioBundle(dir, manifest)
    await mkdir(resolve(dir, "unpacked"))
    // -p: the modes in the archive, whatever the umask; -f -: standard input, whatever $TAPE says.
    execFileSync("tar", ["-xpf", "-", "-C", resolve(dir, "unpacked")], { input: tar })
    assert.equal(await readFile(resolve(dir, "unpacked/intro.md"), "utf8"), "# hi\n")
    assert.equal((await stat(resolve(dir, "unpacked/scripts/step1-verify.sh"))).mode & 0o111, 0o111)
    assert.equal((await stat(resolve(dir, "unpacked/intro.md"))).mode & 0o111, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
