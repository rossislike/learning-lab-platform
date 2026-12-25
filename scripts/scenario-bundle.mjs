// Deterministic tar bundles for scenario manifest v2 directories.
//
// A bundle is what a session pod receives: the manifest, markdown, scripts,
// and (for react scenarios) the workspace/ template. Solutions and solve
// scripts are excluded so learners never receive them.

import { createHash } from "node:crypto"
import { lstat, open, readdir } from "node:fs/promises"
import { posix, relative, resolve, sep } from "node:path"

const MAX_BUNDLE_BYTES = 64 * 1024 * 1024
const MAX_BUNDLE_ENTRIES = 10_000

// Excluded by basename at any depth: build output and dependencies never
// belong in a bundle wherever they appear (workspaces do not ship dist/).
const EXCLUDED_DIRECTORIES = new Set(["node_modules", "dist", ".git"])
// Excluded only at the scenario root: a workspace may legitimately contain a
// `solution` directory of its own (e.g. workspace/src/solution/).
const ROOT_EXCLUDED_DIRECTORIES = new Set(["solution"])
const EXCLUDED_FILES = new Set([".DS_Store", ".vitest-report.json"])

const TAR_BLOCK_SIZE = 512
// Two empty blocks mark the end of a tar archive.
const TAR_TRAILER_SIZE = TAR_BLOCK_SIZE * 2
const MAX_TAR_PATH_BYTES = 99
const TAR_FILE = "0"
const TAR_DIRECTORY = "5"
const FILE_MODE = 0o644
const EXECUTABLE_MODE = 0o755
const ANY_EXECUTE_BIT = 0o111

// The ustar header fields that bundles use, as [offset, length].
const TAR_HEADER = {
  path: [0, 100],
  mode: [100, 8],
  userId: [108, 8],
  groupId: [116, 8],
  size: [124, 12],
  modifiedAt: [136, 12],
  checksum: [148, 8],
  type: [156, 1],
  magic: [257, 6],
  version: [263, 2],
  userName: [265, 32],
  groupName: [297, 32],
}

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex")
}

/**
 * Build the learner-facing bundle for a validated v2 scenario directory.
 * Solve scripts named in the manifest are excluded in addition to the
 * default exclusions (solution/ at the root, node_modules/, dist/), and the
 * bundled manifest.json is rewritten without `steps[].solve`. Everything
 * else is byte-identical to the scenario directory.
 * @param {{ maxBytes?: number, maxEntries?: number }} [limits]
 */
export async function buildScenarioBundle(scenarioDir, manifest, limits = {}) {
  const { maxBytes = MAX_BUNDLE_BYTES, maxEntries = MAX_BUNDLE_ENTRIES } = limits
  const solveScripts = new Set((manifest.steps ?? []).map((step) => step.solve).filter(Boolean))
  const budget = createBudget(maxBytes, maxEntries)
  const entries = await collectEntries(scenarioDir, { excludedPaths: solveScripts, budget })
  if (entries.length === 0) throw new Error(`Scenario directory is empty: ${manifest.slug}`)

  const manifestEntry = entries.find((entry) => entry.path === "manifest.json")
  if (manifestEntry) manifestEntry.contents = bundledManifestContents(manifestEntry.contents)

  const tar = createTar(entries, maxBytes)
  const digest = sha256(tar)
  return {
    tar,
    sha256: digest,
    sizeBytes: tar.length,
    key: `scenarios/${manifest.slug}/bundles/sha256/${digest}.tar`,
    entryPaths: entries.map((entry) => entry.path),
  }
}

function bundledManifestContents(sourceContents) {
  const manifest = sanitizeBundledManifest(JSON.parse(sourceContents.toString("utf8")))
  return Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8")
}

/**
 * The manifest as shipped to learners: identical to the on-disk manifest
 * except that `steps[].solve` is dropped, since the solve scripts themselves
 * are not bundled and a dangling path would only invite a look.
 */
export function sanitizeBundledManifest(manifest) {
  if (!Array.isArray(manifest.steps)) return manifest
  return {
    ...manifest,
    steps: manifest.steps.map((step) => {
      const { solve, ...learnerStep } = step
      void solve
      return learnerStep
    }),
  }
}

// --- Reading a scenario directory

/** Walks a directory into sorted tar entries. */
async function collectEntries(root, { excludedPaths, budget }) {
  const entries = []
  await walk(root)
  return entries

  async function walk(directory) {
    for (const name of await sortedNames(directory)) {
      const absolutePath = resolve(directory, name)
      const archivePath = archivePathOf(root, absolutePath)
      const metadata = await lstat(absolutePath)
      if (metadata.isSymbolicLink()) {
        throw new Error(`Scenario bundles cannot contain symbolic links: ${archivePath}`)
      }
      if (metadata.isDirectory()) {
        if (isExcludedDirectory(name, directory === root)) continue
        budget.addEntry(0)
        entries.push(directoryEntry(archivePath))
        await walk(absolutePath)
        continue
      }
      if (!metadata.isFile()) throw new Error(`Scenario bundles can contain only files: ${archivePath}`)
      if (EXCLUDED_FILES.has(name) || excludedPaths.has(archivePath)) continue
      budget.addEntry(metadata.size)
      entries.push(await fileEntry(absolutePath, archivePath, metadata))
    }
  }
}

/** Sorted by code unit, so that a bundle does not depend on the locale. */
async function sortedNames(directory) {
  return (await readdir(directory)).sort()
}

function archivePathOf(root, absolutePath) {
  const archivePath = relative(root, absolutePath).split(sep).join(posix.sep)
  if (!archivePath || archivePath.startsWith("../") || archivePath.includes("/../")) {
    throw new Error(`Unsafe bundle path: ${archivePath}`)
  }
  if (Buffer.byteLength(archivePath, "utf8") > MAX_TAR_PATH_BYTES) {
    throw new Error(`Bundle path exceeds the portable tar limit: ${archivePath}`)
  }
  return archivePath
}

function isExcludedDirectory(name, isAtRoot) {
  return EXCLUDED_DIRECTORIES.has(name) || (isAtRoot && ROOT_EXCLUDED_DIRECTORIES.has(name))
}

function directoryEntry(archivePath) {
  return { contents: Buffer.alloc(0), mode: EXECUTABLE_MODE, path: `${archivePath}/`, type: TAR_DIRECTORY }
}

async function fileEntry(absolutePath, archivePath, { mode, size }) {
  return {
    contents: await readBoundedFile(absolutePath, size, `Bundle file ${archivePath}`),
    mode: mode & ANY_EXECUTE_BIT ? EXECUTABLE_MODE : FILE_MODE,
    path: archivePath,
    type: TAR_FILE,
  }
}

/** Stops the walk as soon as the bundle would grow past its limits. */
function createBudget(maxBytes, maxEntries) {
  let entryCount = 0
  let tarBytes = TAR_TRAILER_SIZE
  return {
    addEntry(contentBytes) {
      entryCount += 1
      tarBytes += TAR_BLOCK_SIZE + paddedTarSize(contentBytes)
      if (entryCount > maxEntries) throw new Error(`Scenario bundle exceeds ${maxEntries} entries`)
      if (tarBytes > maxBytes) throw new Error(`Scenario bundle exceeds ${maxBytes} bytes`)
    },
  }
}

/** Reads a file that must not be larger than `maximumBytes`, nor change size meanwhile. */
async function readBoundedFile(path, maximumBytes, description) {
  const handle = await open(path, "r")
  try {
    const metadata = await handle.stat()
    if (!metadata.isFile()) throw new Error(`${description} must be a regular file`)
    if (metadata.size > maximumBytes) throw new Error(`${description} exceeds ${maximumBytes} bytes`)
    return await readExactly(handle, metadata.size, description)
  } finally {
    await handle.close()
  }
}

async function readExactly(handle, size, description) {
  const contents = Buffer.alloc(size)
  let offset = 0
  while (offset < size) {
    const { bytesRead } = await handle.read(contents, offset, size - offset, offset)
    if (bytesRead === 0) throw new Error(`${description} changed while being read`)
    offset += bytesRead
  }
  const { bytesRead: extraBytes } = await handle.read(Buffer.alloc(1), 0, 1, size)
  if (extraBytes !== 0) throw new Error(`${description} changed while being read`)
  return contents
}

// --- The tar format

function createTar(entries, maxBytes) {
  const parts = []
  let size = TAR_TRAILER_SIZE
  for (const entry of entries) {
    const paddedSize = paddedTarSize(entry.contents.length)
    parts.push(tarHeader(entry), entry.contents, Buffer.alloc(paddedSize - entry.contents.length))
    size += TAR_BLOCK_SIZE + paddedSize
    if (size > maxBytes) throw new Error(`Scenario bundle exceeds ${maxBytes} bytes`)
  }
  parts.push(Buffer.alloc(TAR_TRAILER_SIZE))
  return Buffer.concat(parts, size)
}

function paddedTarSize(size) {
  return Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE
}

/** Owner and time are fixed, so that equal files give an equal digest. */
function tarHeader(entry) {
  const header = Buffer.alloc(TAR_BLOCK_SIZE)
  writeString(header, TAR_HEADER.path, entry.path)
  writeOctal(header, TAR_HEADER.mode, entry.mode)
  writeOctal(header, TAR_HEADER.userId, 0)
  writeOctal(header, TAR_HEADER.groupId, 0)
  writeOctal(header, TAR_HEADER.size, entry.contents.length)
  writeOctal(header, TAR_HEADER.modifiedAt, 0)
  writeString(header, TAR_HEADER.type, entry.type)
  writeString(header, TAR_HEADER.magic, "ustar\0")
  writeString(header, TAR_HEADER.version, "00")
  writeString(header, TAR_HEADER.userName, "root")
  writeString(header, TAR_HEADER.groupName, "root")
  writeChecksum(header)
  return header
}

/** The sum of all header bytes, counting the checksum field itself as spaces. */
function writeChecksum(header) {
  writeString(header, TAR_HEADER.checksum, " ".repeat(8))
  const checksum = header.reduce((sum, byte) => sum + byte, 0)
  writeString(header, TAR_HEADER.checksum, `${checksum.toString(8).padStart(6, "0")}\0 `)
}

function writeString(header, [offset, length], value) {
  const encoded = Buffer.from(value, "utf8")
  if (encoded.length > length) throw new Error(`Tar field is too long: ${value}`)
  encoded.copy(header, offset)
}

function writeOctal(header, field, value) {
  const [, length] = field
  writeString(header, field, value.toString(8).padStart(length - 1, "0") + "\0")
}

function readString(header, [offset, length]) {
  return header.subarray(offset, offset + length).toString("utf8").replace(/\0.*$/, "")
}

function readOctal(header, field) {
  return Number.parseInt(readString(header, field).trim() || "0", 8)
}

/** Reads a bundle back into `{ path, contents }` entries (tests and tooling). */
export function readTarEntries(archive) {
  const entries = []
  for (let offset = 0; offset + TAR_BLOCK_SIZE <= archive.length; ) {
    const header = archive.subarray(offset, offset + TAR_BLOCK_SIZE)
    if (header.every((byte) => byte === 0)) break
    const size = readOctal(header, TAR_HEADER.size)
    const start = offset + TAR_BLOCK_SIZE
    entries.push({ path: readString(header, TAR_HEADER.path), contents: archive.subarray(start, start + size) })
    offset = start + paddedTarSize(size)
  }
  return entries
}

export function listTarEntries(archive) {
  return readTarEntries(archive).map((entry) => entry.path)
}
