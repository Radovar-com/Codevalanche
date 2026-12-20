import fs from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import ts from "typescript"

const runtimeRequire = createRequire(import.meta.url)
const root = path.join(import.meta.dirname, "..", "..")

/** Import coverage for older explicit maps; React remains the caller's module. */
export async function codevalancheNativeButtonModuleMap(): Promise<Record<string, string>> {
  const packages = ["@radix-ui/react-slot", "@radix-ui/react-compose-refs", "class-variance-authority", "clsx", "tailwind-merge"]
  const modules = await Promise.all(packages.map(async spec => [spec, await fs.readFile(runtimeRequire.resolve(spec), "utf8")] as const))
  for (const [spec, file] of [
    ["@/components/ui/button", "components/ui/button.tsx"],
    ["@/components/ui/input", "components/ui/input.tsx"],
    ["@/components/ui/search-field", "components/ui/search-field.tsx"],
    ["@/components/ui/status", "components/ui/status.tsx"],
    ["@/lib/ui/surface-styles", "lib/ui/surface-styles.ts"],
    ["@/lib/utils", "lib/utils.ts"],
    ["@/lib/ui/interaction-styles", "lib/ui/interaction-styles.ts"],
  ]) {
    modules.push([spec!, ts.transpileModule(await fs.readFile(path.join(root, file!), "utf8"), {
      fileName: file, compilerOptions: { esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText])
  }
  return Object.fromEntries(modules)
}
