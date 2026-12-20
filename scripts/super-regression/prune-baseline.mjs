#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { enumerateCodevalancheProductTests } from "../codevalanche-product-test-inventory.mjs"

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), "../..")
const BASELINE_PATH = path.join(
  REPO_ROOT,
  "tests",
  "super-regression",
  "manifest",
  "baseline.known-red.json",
)

export function pruneMissingKnownRedFile({ baseline, file, liveFiles }) {
  if (!baseline || typeof baseline !== "object" || !Array.isArray(baseline.knownRed)) {
    throw new Error("known-red baseline is invalid")
  }
  if (typeof file !== "string" || !file.trim()) throw new Error("target file is required")
  if (liveFiles.has(file)) throw new Error(`refusing to prune live product test: ${file}`)
  const matches = baseline.knownRed.filter((entry) => entry?.file === file)
  if (matches.length > 1) throw new Error(`known-red baseline repeats target: ${file}`)
  return {
    baseline: {
      ...baseline,
      knownRed: baseline.knownRed.filter((entry) => entry?.file !== file),
    },
    removed: matches.map((entry) => entry.file),
  }
}

function valueFor(args, flag) {
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : null
}

function main(args = process.argv.slice(2)) {
  const file = valueFor(args, "--file")
  if (!file) throw new Error("usage: prune-baseline.mjs --file <product-test-path> [--write]")
  const known = new Set(["--file", file, "--write"])
  const unknown = args.filter((arg) => !known.has(arg))
  if (unknown.length > 0) throw new Error(`unknown argument(s): ${unknown.join(", ")}`)
  const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8"))
  const liveFiles = new Set(enumerateCodevalancheProductTests(REPO_ROOT))
  const result = pruneMissingKnownRedFile({ baseline, file, liveFiles })
  if (args.includes("--write") && result.removed.length > 0) {
    writeFileSync(BASELINE_PATH, `${JSON.stringify(result.baseline, null, 2)}\n`, "utf8")
  }
  process.stdout.write(`${JSON.stringify({
    file,
    removed: result.removed,
    remainingKnownRed: result.baseline.knownRed.length,
    wrote: args.includes("--write") && result.removed.length > 0,
  })}\n`)
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH) {
  try {
    process.exitCode = main()
  } catch (error) {
    process.stderr.write(`prune-baseline: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 2
  }
}
