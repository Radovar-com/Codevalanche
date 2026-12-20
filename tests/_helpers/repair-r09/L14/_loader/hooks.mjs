// L14 — hook-uri de rezolvare pentru Node (alias "@/", extensii omise, .tsx → JS, stub server-only). Doar pentru testele de vânătoare.
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { pathToFileURL, fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..")
const require = createRequire(path.join(ROOT, "package.json"))
const ts = require("typescript")
const EXTS = [".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs", ".json"]

function isFile(p) {
  try { return fs.statSync(p).isFile() } catch { return false }
}
function probe(base) {
  if (isFile(base)) return base
  for (const e of EXTS) if (isFile(base + e)) return base + e
  for (const e of EXTS) if (isFile(path.join(base, "index" + e))) return path.join(base, "index" + e)
  return null
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "server-only" || specifier === "client-only") return { url: "data:text/javascript,export default {}", shortCircuit: true }
  let target = null
  if (specifier.startsWith("@/")) target = path.join(ROOT, specifier.slice(2))
  else if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL && context.parentURL.startsWith("file:")) {
    target = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier)
  }
  if (target) {
    const found = probe(target)
    if (found) return { url: pathToFileURL(found).href, shortCircuit: true }
  }
  try {
    return await nextResolve(specifier, context)
  } catch (error) {
    if (error && (error.code === "ERR_MODULE_NOT_FOUND" || error.code === "ERR_UNSUPPORTED_DIR_IMPORT")) {
      try {
        const parent = context.parentURL && context.parentURL.startsWith("file:") ? fileURLToPath(context.parentURL) : path.join(ROOT, "package.json")
        return { url: pathToFileURL(createRequire(parent).resolve(specifier)).href, shortCircuit: true }
      } catch { /* fall through */ }
    }
    throw error
  }
}

export async function load(url, context, nextLoad) {
  if (url.endsWith(".tsx")) {
    const file = fileURLToPath(url)
    const out = ts.transpileModule(fs.readFileSync(file, "utf8"), {
      compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
      fileName: file,
    }).outputText
    return { format: "module", source: out, shortCircuit: true }
  }
  return nextLoad(url, context)
}
