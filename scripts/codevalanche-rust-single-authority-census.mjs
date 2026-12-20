#!/usr/bin/env node

import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import ts from "typescript"

const PRODUCT_ROOTS = ["lib", "app", "desktop", "components", "hooks", "db", "agents"]
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"])
const IGNORED_DIRECTORIES = new Set(["node_modules", ".next", ".git", "target", "dist", "dist-electron"])

export const RETIRED_CROSS_LANGUAGE_SELECTORS = Object.freeze([
  Object.freeze({
    env: "CODEVALANCHE_WORKSPACE_SEARCH_ENGINE",
    authority: "workspace search candidate selection",
    retiredOn: "2026-08-17",
  }),
  Object.freeze({
    env: "CODEVALANCHE_DESKTOP_HARDWARE_ADMISSION_AUTHORITY",
    authority: "desktop hardware admission",
    retiredOn: "2026-08-18",
  }),
  Object.freeze({
    env: "CODEVALANCHE_MANAGED_ENGINE_ENGINE",
    authority: "managed local engine backing host",
    retiredOn: "2026-08-18",
  }),
  Object.freeze({
    env: "CODEVALANCHE_MANAGED_ENGINE_CONTROL_PLANE",
    authority: "managed local engine control plane",
    retiredOn: "2026-08-18",
  }),
  Object.freeze({
    env: "CODEVALANCHE_DESKTOP_PTY_IMPLEMENTATION",
    authority: "desktop PTY implementation",
    retiredOn: "2026-08-18",
  }),
])

function toPosix(value) {
  return value.split(path.sep).join("/")
}

async function collectSourceFiles(root) {
  const files = []
  const visit = async (directory) => {
    const entries = await fs.readdir(directory, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isDirectory() && IGNORED_DIRECTORIES.has(entry.name)) continue
      const absolute = path.join(directory, entry.name)
      if (entry.isDirectory()) await visit(absolute)
      else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        files.push(absolute)
      }
    }
  }
  for (const relative of PRODUCT_ROOTS) {
    const absolute = path.join(root, relative)
    const stat = await fs.stat(absolute).catch(() => null)
    if (stat?.isDirectory()) await visit(absolute)
  }
  return files.sort((left, right) => toPosix(left).localeCompare(toPosix(right), "en"))
}

function scriptKind(file) {
  const extension = path.extname(file).toLowerCase()
  if (extension === ".tsx") return ts.ScriptKind.TSX
  if (extension === ".jsx") return ts.ScriptKind.JSX
  if ([".js", ".mjs", ".cjs"].includes(extension)) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

function inspectSource(file, sourceText) {
  const source = ts.createSourceFile(
    file,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKind(file),
  )
  const languageLiterals = new Set()
  let hasBranch = false
  let implementationBranch = false

  const visit = (node) => {
    if (ts.isStringLiteralLike(node)) {
      const value = node.text.trim().toLowerCase()
      if (value === "typescript" || value === "rust") languageLiterals.add(value)
    }
    if (
      ts.isIfStatement(node)
      || ts.isConditionalExpression(node)
      || ts.isSwitchStatement(node)
    ) {
      hasBranch = true
      const branchText = node.getText(source)
      if (/typescript/iu.test(branchText) && /rust/iu.test(branchText)) {
        implementationBranch = true
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)

  if (!languageLiterals.has("typescript") || !languageLiterals.has("rust")) return null

  const envDriven = (
    /\bprocess\s*\.\s*env\b/u.test(sourceText)
    || /\bNodeJS\s*\.\s*ProcessEnv\b/u.test(sourceText)
    || /\benv\s*\[[^\]]+\]/u.test(sourceText)
    || /\benv\s*\.\s*[A-Z][A-Z0-9_]+\b/u.test(sourceText)
  )
  const namedAsImplementationChoice = (
    /\b(?:DEFAULT|SELECTED|ACTIVE|CURRENT)_[A-Z0-9_]*(?:ENGINE|IMPLEMENTATION)\b/u.test(sourceText)
    || /\b(?:ENGINE|IMPLEMENTATION)_[A-Z0-9_]*(?:DEFAULT|SELECTOR)\b/u.test(sourceText)
  )
  const branchesBetweenImplementations = implementationBranch || (
    hasBranch
    && /\b(?:engine|implementation|runtime)\b/iu.test(sourceText)
    && /(?:with|use|run|search|execute)[A-Za-z0-9_]*(?:TypeScript|Rust)/u.test(sourceText)
  )

  if (!(branchesBetweenImplementations && (envDriven || namedAsImplementationChoice))) return null

  return {
    envDriven,
    namedAsImplementationChoice,
    branchesBetweenImplementations,
    envKeys: [...new Set(sourceText.match(/\bCODEVALANCHE_[A-Z0-9_]+\b/gu) ?? [])].sort(),
  }
}

export async function scanCrossLanguageImplementationSelectors(root) {
  const absoluteRoot = path.resolve(root)
  const violations = []
  for (const file of await collectSourceFiles(absoluteRoot)) {
    const sourceText = await fs.readFile(file, "utf8")
    const finding = inspectSource(file, sourceText)
    if (!finding) continue
    violations.push({
      relativePath: toPosix(path.relative(absoluteRoot, file)),
      ...finding,
    })
  }
  return violations
}

async function main() {
  const root = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), ".."))
  const violations = await scanCrossLanguageImplementationSelectors(root)
  process.stdout.write(`${JSON.stringify({ ok: violations.length === 0, root, violations }, null, 2)}\n`)
  if (violations.length > 0) process.exitCode = 1
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  main().catch((error) => {
    process.stderr.write(`${error?.stack || error}\n`)
    process.exitCode = 2
  })
}
