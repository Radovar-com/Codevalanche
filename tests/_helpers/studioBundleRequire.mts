// Loads the relative modules a Studio locale bundle imports (shared copy such
// as the usage-limit messages) when a test evaluates the bundle source in
// isolation. Only files under lib/localization are allowed.
import fs from "node:fs"
import path from "node:path"
import vm from "node:vm"
import ts from "typescript"

const localization = path.resolve(import.meta.dirname, "../../lib/localization")

export function studioBundleRequire(specifier: string, from = path.join(localization, "bundles")): Record<string, unknown> {
  const file = path.resolve(from, specifier)
  if (!specifier.startsWith(".") || !file.startsWith(localization + path.sep)) throw new Error(`Unexpected runtime dependency: ${specifier}`)
  const compiled = ts.transpileModule(fs.readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports: Record<string, unknown> = {}
  vm.runInNewContext(compiled, { exports, require: (next: string) => studioBundleRequire(next, path.dirname(file)) })
  return exports
}
