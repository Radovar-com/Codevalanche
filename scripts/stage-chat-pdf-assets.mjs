import { cpSync, mkdirSync, rmSync, existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const standalone = process.argv.includes("--standalone")
const targetRoot = standalone ? path.join(root, ".next/standalone") : root
if (standalone && !existsSync(targetRoot)) throw new Error("Build the standalone application before staging PDF assets.")
const target = path.join(targetRoot, "public/vendor/pdfjs")
mkdirSync(target, { recursive: true })
for (const directory of ["wasm", "cmaps", "standard_fonts"]) {
  const destination = path.join(target, directory)
  rmSync(destination, { recursive: true, force: true })
  cpSync(path.join(root, "node_modules/pdfjs-dist", directory), destination, { recursive: true })
}
cpSync(path.join(root, "node_modules/pdfjs-dist/LICENSE"), path.join(target, "LICENSE"))
console.log(`Staged local PDF assets (${standalone ? "standalone" : "development/build"}).`)
