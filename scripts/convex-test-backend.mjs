// Runs the real functions in convex/ against convex-test's in-memory backend
// under `node --test`. Convex modules import each other without extensions
// (the Convex bundler resolves those); the hook does the same for Node.

import { readdirSync } from "node:fs"
import { registerHooks } from "node:module"
import { convexTest } from "convex-test"

const convexDir = new URL("../convex/", import.meta.url)

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      if (!specifier.startsWith(".") || !context.parentURL?.startsWith(convexDir.href)) throw error
      return nextResolve(`${specifier}${specifier.includes("_generated/") ? ".js" : ".ts"}`, context)
    }
  },
})

const modules = Object.fromEntries(
  [
    "_generated/api.js",
    "_generated/server.js",
    ...readdirSync(convexDir).filter((name) => name.endsWith(".ts") && !name.endsWith(".d.ts")),
  ].map((name) => [`./${name}`, () => import(new URL(name, convexDir).href)]),
)

export async function createBackend() {
  const { default: schema } = await import(new URL("schema.ts", convexDir).href)
  return convexTest(schema, modules)
}
