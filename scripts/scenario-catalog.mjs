// Loads and validates the scenario catalog under scenarios/:
//
//   scenarios/<area>/area.json
//   scenarios/<area>/<scenario>/manifest.json   (schemaVersion 2)
//
// Shared by the importer and the smoke test. Validation is schema-first
// (scenarios/manifest.schema.json, scenarios/area.schema.json) followed by
// the cross-checks the schema cannot express.

import { access, readdir, readFile, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { formatSchemaErrors, validateAgainstSchema } from "./json-schema.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const projectRoot = resolve(__dirname, "..");
export const scenariosRoot = resolve(projectRoot, "scenarios");

const DIFFICULTY_LEVELS = { easy: 1, medium: 2, hard: 3 };
const DEFAULT_TABS = { terminal: ["terminal"], react: ["terminal", "editor", "preview"] };
// In the order in which seed records list them.
const STEP_SCRIPTS = ["setup", "verify", "solve"];
const REACT_REQUIRED_PACKAGE_SCRIPTS = ["dev", "test"];
const PLAYGROUND_DIRECTORY = "playground";
const PLAYGROUND_DISPLAY_ORDER = 0;

// Installs, builds and test runs write these into a scenario's workspace/;
// nobody authors them.
const GENERATED_DIRECTORIES = new Set(["node_modules", "dist", "build"]);
const GENERATED_FILE = /^(\.DS_Store|\.vitest-report\.json|vite\.config\.d\.ts|.*\.tsbuildinfo)$/;

export class CatalogError extends Error {}

function fail(message) {
  throw new CatalogError(`[scenario-catalog] ${message}`);
}

// --- The catalog

export async function loadCatalog(root = scenariosRoot) {
  const manifestSchema = await loadSchema("manifest.schema.json");
  const areaSchema = await loadSchema("area.schema.json");
  const areas = [];
  const scenarios = [];
  for (const areaDir of await subdirectories(root)) {
    const area = await loadArea(areaDir, areaSchema);
    if (!area) continue;
    areas.push(area);
    for (const scenarioDir of await subdirectories(areaDir)) {
      const scenario = await loadScenarioOfArea(scenarioDir, area, manifestSchema);
      if (!scenario) continue;
      assertUniqueSlug(scenario, scenarios);
      scenarios.push(scenario);
    }
  }
  return { areas: areas.sort(byAreaOrder), scenarios: scenarios.sort(byScenarioOrder) };
}

/** Null when only generated files are left of the area. */
async function loadArea(areaDir, areaSchema) {
  const directoryName = basename(areaDir);
  const areaPath = resolve(areaDir, "area.json");
  if (!(await pathExists(areaPath))) {
    if (await holdsAuthoredFiles(areaDir)) fail(`scenarios/${directoryName}/ has no area.json`);
    return null;
  }
  const area = await readJson(areaPath);
  assertSchema(areaSchema, area, displayPath(areaPath));
  if (area.slug !== directoryName) {
    fail(`${displayPath(areaPath)} slug "${area.slug}" must match its directory name`);
  }
  return area;
}

/** Null when only generated files are left of the scenario. */
async function loadScenarioOfArea(scenarioDir, area, manifestSchema) {
  const directoryName = basename(scenarioDir);
  const manifestPath = resolve(scenarioDir, "manifest.json");
  if (!(await pathExists(manifestPath))) {
    if (await holdsAuthoredFiles(scenarioDir)) fail(`scenarios/${area.slug}/${directoryName}/ has no manifest.json`);
    return null;
  }
  const scenario = await loadScenario(manifestPath, { manifestSchema, areaSlug: area.slug });
  if (directoryName === PLAYGROUND_DIRECTORY) assertPlayground(scenario);
  else assertOrdinaryScenario(scenario, directoryName);
  return scenario;
}

/**
 * Whether anyone wrote something under this directory. Git leaves ignored
 * build output behind when it removes a scenario or an area (switching
 * branches); a directory with nothing else in it is not a broken scenario.
 */
async function holdsAuthoredFiles(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!GENERATED_DIRECTORIES.has(entry.name) && (await holdsAuthoredFiles(resolve(directory, entry.name)))) return true;
    } else if (!GENERATED_FILE.test(entry.name)) return true;
  }
  return false;
}

// Playground rule, both directions: the `playground/` directory holds exactly
// the scenario whose slug is `<area>-playground` (slugs are global, so the
// area prefix keeps them unique), and that slug may only live there. Every
// other scenario's slug is its directory name. displayOrder 0 is reserved for
// playgrounds.
function playgroundSlugOf(areaSlug) {
  return `${areaSlug}-playground`;
}

function assertPlayground({ manifest, manifestPath, steps }) {
  const display = displayPath(manifestPath);
  const playgroundSlug = playgroundSlugOf(manifest.area);
  if (manifest.slug !== playgroundSlug) {
    fail(`${display} lives in playground/ so its slug must be "${playgroundSlug}" (got "${manifest.slug}")`);
  }
  if (steps.length !== 0) fail(`${display} is a playground and must not define steps`);
  if (manifest.displayOrder !== PLAYGROUND_DISPLAY_ORDER) {
    fail(`${display} is a playground and must use displayOrder ${PLAYGROUND_DISPLAY_ORDER}`);
  }
}

function assertOrdinaryScenario({ manifest, manifestPath }, directoryName) {
  const display = displayPath(manifestPath);
  const { slug, area, displayOrder } = manifest;
  if (slug === playgroundSlugOf(area)) {
    fail(`${display} slug "${slug}" is the area playground and must live in scenarios/${area}/playground/`);
  }
  if (slug !== directoryName) fail(`${display} slug "${slug}" must match its directory name`);
  if (displayOrder === PLAYGROUND_DISPLAY_ORDER) {
    fail(`${display} displayOrder ${PLAYGROUND_DISPLAY_ORDER} is reserved for the area playground`);
  }
}

function assertUniqueSlug({ manifest: { slug }, manifestPath }, loadedScenarios) {
  const existing = loadedScenarios.find((scenario) => scenario.manifest.slug === slug);
  if (existing) {
    fail(`duplicate scenario slug "${slug}" in ${displayPath(existing.manifestPath)} and ${displayPath(manifestPath)}`);
  }
}

function byAreaOrder(a, b) {
  return a.displayOrder - b.displayOrder || a.slug.localeCompare(b.slug);
}

function byScenarioOrder({ manifest: a }, { manifest: b }) {
  return a.area.localeCompare(b.area) || a.displayOrder - b.displayOrder || a.slug.localeCompare(b.slug);
}

// --- One scenario

export async function loadScenario(manifestPath, { manifestSchema, areaSlug } = {}) {
  manifestSchema ??= await loadSchema("manifest.schema.json");
  const display = displayPath(manifestPath);
  const manifest = await readJson(manifestPath);
  assertSchema(manifestSchema, manifest, display);
  if (areaSlug !== undefined && manifest.area !== areaSlug) {
    fail(`${display} declares area "${manifest.area}" but lives under scenarios/${areaSlug}/`);
  }
  const tabs = manifest.tabs ?? DEFAULT_TABS[manifest.kind];
  assertKindMatchesContents(manifest, tabs, display);

  const source = { scenarioDir: dirname(manifestPath), display };
  const intro = await loadMarkdown(source, manifest.intro, "intro");
  const finish = await loadMarkdown(source, manifest.finish, "finish");
  if (manifest.setup) await requireFile(source, manifest.setup, "setup script");
  const steps = await loadSteps(source, manifest.steps);
  if (manifest.kind === "react") await assertReactWorkspace(source);

  return {
    manifest,
    manifestPath,
    scenarioDir: source.scenarioDir,
    tabs,
    intro,
    finish,
    steps,
    difficultyLevel: DIFFICULTY_LEVELS[manifest.difficulty],
  };
}

function assertKindMatchesContents({ kind, react }, tabs, display) {
  if (kind === "react") {
    if (!react) fail(`${display} has kind "react" and must define the react block`);
    return;
  }
  if (react) fail(`${display} has kind "${kind}" and must not define the react block`);
  if (tabs.some((tab) => tab !== "terminal")) fail(`${display} terminal scenarios may only use the terminal tab`);
}

/** The steps with their markdown inlined; every script they name exists. */
async function loadSteps(source, manifestSteps) {
  const steps = [];
  const seenContent = new Set();
  for (const [index, step] of manifestSteps.entries()) {
    const label = `steps[${index}]`;
    if (seenContent.has(step.content)) fail(`${source.display} ${label} reuses ${step.content}`);
    seenContent.add(step.content);
    const loadedStep = { title: step.title, content: await loadMarkdown(source, step.content, `${label}.content`) };
    for (const name of STEP_SCRIPTS) {
      if (!step[name]) continue;
      await requireFile(source, step[name], `${label}.${name}`);
      loadedStep[name] = step[name];
    }
    steps.push(loadedStep);
  }
  return steps;
}

async function assertReactWorkspace({ scenarioDir, display }) {
  const workspaceDir = resolve(scenarioDir, "workspace");
  if (!(await pathExists(workspaceDir))) {
    fail(`${display} is a react scenario but has no workspace/ directory`);
  }
  const packagePath = resolve(workspaceDir, "package.json");
  if (!(await pathExists(packagePath))) {
    fail(`${display} workspace/ must contain package.json`);
  }
  const packageJson = await readJson(packagePath);
  for (const scriptName of REACT_REQUIRED_PACKAGE_SCRIPTS) {
    if (typeof packageJson.scripts?.[scriptName] !== "string") {
      fail(`${display} workspace/package.json must define scripts.${scriptName}`);
    }
  }
}

// --- The seed record

/** Shape stored by the control plane (and written to control-plane/domain/scenarioSeedData.ts). */
export function toSeedRecord(scenario, areasBySlug) {
  const { manifest } = scenario;
  const area = areasBySlug.get(manifest.area);
  return {
    manifestVersion: 2,
    slug: manifest.slug,
    area: manifest.area,
    // Directory relative to scenarios/; the dispatcher mounts it as the bundle in local mode.
    sourceDir: relative(scenariosRoot, scenario.scenarioDir).split(sep).join("/"),
    kind: manifest.kind,
    title: manifest.title,
    summary: manifest.summary,
    difficulty: scenario.difficultyLevel,
    difficultyLabel: manifest.difficulty,
    tags: manifest.tags,
    status: manifest.status,
    displayOrder: manifest.displayOrder,
    ttlSeconds: manifest.ttlSeconds,
    tabs: scenario.tabs,
    workspace: manifest.workspace,
    ...(manifest.setup ? { setup: manifest.setup } : {}),
    intro: scenario.intro,
    finish: scenario.finish,
    steps: scenario.steps.map(withoutSolve),
    // Compatibility with the current dashboard grouping (removed in Phase 4).
    domainTitle: area.title,
    domainSummary: area.summary,
    scenarioLabel: manifest.kind === "react" ? "React scenario" : "Terminal scenario",
    ...(manifest.kind === "react" ? reactSeedFields(scenario) : {}),
  };
}

function withoutSolve(step) {
  const learnerStep = { ...step };
  delete learnerStep.solve;
  return learnerStep;
}

function reactSeedFields({ manifest: { react }, scenarioDir, steps }) {
  // Scenarios without a verify step (playgrounds) ship no tests, and vitest
  // exits 1 when it finds none; --passWithNoTests keeps the legacy Check
  // button green there.
  const noTestsFlag = steps.some((step) => step.verify) ? "" : " --passWithNoTests";
  return {
    react,
    // Legacy local Docker runner inputs (removed in Phase 3).
    templatePath: displayPath(resolve(scenarioDir, "workspace")),
    previewCommand: react.devCommand,
    validationCommand: `${react.testCommand}${noTestsFlag} --reporter=json`,
  };
}

// --- Files

/** The path as messages show it: relative to the project. */
export function displayPath(path) {
  return relative(projectRoot, path);
}

async function pathExists(path) {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/** Sorted by name, so that the error reported first does not depend on the file system. */
async function subdirectories(directory) {
  return (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => resolve(directory, entry.name));
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    fail(`${displayPath(path)} is not valid JSON: ${error.message}`);
  }
}

async function loadSchema(name) {
  return readJson(resolve(scenariosRoot, name));
}

function assertSchema(schema, value, label) {
  const errors = validateAgainstSchema(schema, value);
  if (errors.length > 0) fail(`${label} is invalid:\n${formatSchemaErrors(errors)}`);
}

async function requireFile({ scenarioDir, display }, relativePath, label) {
  const absolute = resolve(scenarioDir, relativePath);
  if (relative(scenarioDir, absolute).startsWith("..")) {
    fail(`${display} ${label} must stay inside the scenario directory: ${relativePath}`);
  }
  if (!(await pathExists(absolute))) {
    fail(`${display} references missing ${label}: ${relativePath}`);
  }
  const metadata = await stat(absolute);
  if (!metadata.isFile()) fail(`${display} ${label} is not a file: ${relativePath}`);
  return absolute;
}

async function loadMarkdown(source, relativePath, label) {
  const absolute = await requireFile(source, relativePath, label);
  const content = await readFile(absolute, "utf8");
  if (content.trim().length === 0) fail(`${source.display} ${label} is empty: ${relativePath}`);
  return content;
}
