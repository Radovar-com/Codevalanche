import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import ts from "typescript"

const root = path.join(import.meta.dirname, "../../components/ui/icons")
const requirePackage = createRequire(import.meta.url)
const loaded = new Map<string, Record<string, unknown>>()

/** Loads the real static icon definitions for the small server-render fixtures. */
export function loadCodevalancheIconDefinitions(file = "definitions"): Record<string, unknown> {
  const cached = loaded.get(file)
  if (cached) return cached
  const absolute = path.join(root, file + ".tsx")
  const record = { exports: {} as Record<string, unknown> }
  loaded.set(file, record.exports)
  const output = ts.transpileModule(readFileSync(absolute, "utf8"), {
    fileName: absolute,
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const requireModule = (specifier: string) => specifier.startsWith("./")
    ? loadCodevalancheIconDefinitions(specifier.slice(2))
    : requirePackage(specifier)
  new Function("require", "module", "exports", output)(requireModule, record, record.exports)
  return record.exports
}
