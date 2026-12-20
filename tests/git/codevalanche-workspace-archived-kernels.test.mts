import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

const ACTIVE_IMPORT_ROOTS = ["app", "lib"]
const SOURCE_FILE_PATTERN = /\.(?:ts|tsx|mts|cts)$/
const IMPORT_SPECIFIER_PATTERN =
  /\bimport\s+(?:type\s+)?(?:[^"'()]*?\s+from\s+)?["']([^"']+)["']|\bexport\s+(?:type\s+)?(?:[^"']*?\s+from\s+)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/g
const ARCHIVED_KERNEL_SPECIFIER_PATTERN = /(?:^|\/)(?:kernel3|kernel4|kernelC[1-4])(?:\/|$)|(?:^|\/)archive\/kernels(?:\/|$)/
const ALLOWED_ACTIVE_RUN_KERNEL_WRAPPERS = new Set([
  "lib/codevalanche/workspace/kernelC5/runKernelC5.ts",
])

test("active app/lib modules do not import archived generation kernels", () => {
  const violations: string[] = []

  for (const sourceFile of collectSourceFiles(ACTIVE_IMPORT_ROOTS)) {
    const source = readFileSync(path.resolve(sourceFile), "utf8")
    for (const specifier of extractImportSpecifiers(source)) {
      const normalizedSpecifier = specifier.replace(/\\/g, "/")
      if (ARCHIVED_KERNEL_SPECIFIER_PATTERN.test(normalizedSpecifier)) {
        violations.push(`${sourceFile} imports ${specifier}`)
      }
    }
  }

  assert.deepEqual(violations, [])
})

test("active app/lib keeps runKernel wrappers limited to the promoted challenger", () => {
  const wrappers = collectSourceFiles(ACTIVE_IMPORT_ROOTS)
    .filter((sourceFile) => /^runKernel.*\.ts$/.test(path.basename(sourceFile)))
    .filter((sourceFile) => !ALLOWED_ACTIVE_RUN_KERNEL_WRAPPERS.has(sourceFile))

  assert.deepEqual(wrappers, [])
})

function extractImportSpecifiers(source: string): string[] {
  const specifiers: string[] = []
  for (const match of source.matchAll(IMPORT_SPECIFIER_PATTERN)) {
    const specifier = match[1] ?? match[2] ?? match[3]
    if (specifier) {
      specifiers.push(specifier)
    }
  }
  return specifiers
}

function collectSourceFiles(relativeRoots: readonly string[]): string[] {
  const files: string[] = []
  for (const root of relativeRoots) {
    walk(path.resolve(root), files)
  }
  return files.sort((left, right) => left.localeCompare(right))
}

function walk(directory: string, files: string[]) {
  if (!existsSync(directory)) return

  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".next" || entry.name === "archive") {
      continue
    }

    const absolutePath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      walk(absolutePath, files)
      continue
    }

    if (entry.isFile() && SOURCE_FILE_PATTERN.test(entry.name)) {
      files.push(path.relative(process.cwd(), absolutePath).replace(/\\/g, "/"))
    }
  }
}
