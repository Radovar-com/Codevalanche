// Resolve the repository's `@/…` tsconfig alias for plain Node.
//
// Route modules under `app/api` are written against the Next alias, so they can
// only be loaded by webpack/Turbopack today. A measurement script that wants to
// time the same code the sidecar runs needs the same mapping without a bundler.
// Registered with `module.register()`; it maps `@/x` to `<repo root>/x` and
// otherwise gets out of the way.

import path from "node:path"
import { pathToFileURL } from "node:url"

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..")

export function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith("@/")) {
    return nextResolve(pathToFileURL(path.join(ROOT, specifier.slice(2))).href, context)
  }
  return nextResolve(specifier, context)
}
