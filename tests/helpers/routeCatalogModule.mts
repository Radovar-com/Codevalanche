// The generated route catalog (lib/generated/contracts/workspace-routes) as one CommonJS
// module, for tests that assemble their own module map: screens import it by a relative
// path (P07), so a hand-built bundle has to answer every spelling of that path.
import { readFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"

const CATALOG = "lib/generated/contracts/workspace-routes/index.ts"

/** The catalog compiled to CommonJS. It has no imports of its own. */
export function routeCatalogCommonJs(root = process.cwd()): string {
  return ts.transpileModule(readFileSync(path.join(root, CATALOG), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
}

/** Every specifier a source file uses for the catalog, from one to five levels up, plus the alias. */
export const ROUTE_CATALOG_SPECIFIERS: readonly string[] = [
  "@/lib/generated/contracts/workspace-routes/index.ts",
  "@/lib/generated/contracts/workspace-routes",
  "../generated/contracts/workspace-routes/index.ts",
  "../../generated/contracts/workspace-routes/index.ts",
  "../../../generated/contracts/workspace-routes/index.ts",
  ...[1, 2, 3, 4, 5].map(depth => "../".repeat(depth) + "lib/generated/contracts/workspace-routes/index.ts"),
]

/** True when `id` names the catalog. */
export const isRouteCatalogSpecifier = (id: string) => id.endsWith("generated/contracts/workspace-routes/index.ts")
  || id.endsWith("generated/contracts/workspace-routes")
