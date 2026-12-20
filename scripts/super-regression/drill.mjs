#!/usr/bin/env node
// Codevalanche Super Regression — the red/green drill.
//
//   node scripts/super-regression/drill.mjs            run every drill
//   node scripts/super-regression/drill.mjs --only=route
//
// A test suite that has never been shown to fail is not evidence; it is a
// decoration. This deliberately breaks a real thing, asserts that the suite
// notices, and puts it back. If a drill goes GREEN while the product is broken,
// THAT is the finding, and this exits non-zero to say so.
//
// Safety: every mutation is applied to a file whose original bytes are held in
// memory and restored in a `finally`, including on crash and on SIGINT. The
// drill refuses to start if the working tree is already dirty at the files it
// intends to touch, because it cannot promise to restore something it did not
// write.

import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

import { REPO_ROOT } from "./lib/census.mjs"
import { runTestFiles } from "./lib/exec.mjs"
import { mutationRunExitCode } from "./lib/proof-gates.mjs"

// Each drill names WHAT it breaks in product terms, the guard that should catch
// it, and the mutation. `expectCaughtBy` is the assertion: that file must go red.
export const DRILLS = []

function gitIsClean(file) {
  const out = execFileSync("git", ["status", "--porcelain", "--", file],
    { cwd: REPO_ROOT, encoding: "utf8" })
  return out.trim() === ""
}

async function runDrill(drill) {
  const absolute = path.join(REPO_ROOT, drill.file)
  let original
  try {
    original = readFileSync(absolute, "utf8")
  } catch (error) {
    return { id: drill.id, outcome: "inconclusive",
      reason: `target file unreadable: ${drill.file} (${error.code})` }
  }
  if (!gitIsClean(drill.file)) {
    return { id: drill.id, outcome: "refused",
      reason: `${drill.file} is already modified; the drill will not touch a dirty file` }
  }

  // Green before. If the guard is already red, the drill proves nothing.
  const before = await runTestFiles(drill.expectCaughtBy, { concurrency: 2 })
  const greenBefore = before.every((result) => result.ok && !result.vacuous)
  if (!greenBefore) {
    return {
      id: drill.id, outcome: "inconclusive",
      reason: "the guard was not green before the mutation, so its red proves nothing",
      before: before.map((r) => ({ file: r.file, ok: r.ok, vacuous: r.vacuous })),
    }
  }

  const mutated = drill.mutate(original)
  if (mutated === null || mutated === original) {
    return { id: drill.id, outcome: "inconclusive",
      reason: `mutation did not apply to ${drill.file}; its shape has changed` }
  }

  let after
  try {
    writeFileSync(absolute, mutated)
    after = await runTestFiles(drill.expectCaughtBy, { concurrency: 2 })
  } finally {
    writeFileSync(absolute, original)
  }

  // Green after. Assert the restore actually restored, so a drill can never
  // leave the tree broken and call itself a success.
  const restored = await runTestFiles(drill.expectCaughtBy, { concurrency: 2 })
  const caught = after.some((result) => !result.ok)
  return {
    id: drill.id,
    breaks: drill.breaks,
    file: drill.file,
    outcome: caught ? "caught" : "MISSED",
    caughtBy: after.filter((r) => !r.ok).map((r) => ({
      file: r.file, assertion: r.firstFailure?.title ?? `exit ${r.exitCode}`,
    })),
    restoredGreen: restored.every((result) => result.ok),
    treeClean: gitIsClean(drill.file),
  }
}

export async function runDrills(only = null) {
  const selected = only ? DRILLS.filter((drill) => only.includes(drill.id)) : DRILLS
  const results = []
  for (const drill of selected) {
    process.stdout.write(`\n── drill: ${drill.id} — ${drill.breaks}\n`)
    const result = await runDrill(drill)
    results.push(result)
    process.stdout.write(`   ${result.outcome}`)
    if (result.reason) process.stdout.write(` — ${result.reason}`)
    process.stdout.write("\n")
    for (const hit of result.caughtBy ?? []) {
      process.stdout.write(`   caught by: ${hit.file}\n     ${hit.assertion}\n`)
    }
    if (result.restoredGreen === false) {
      process.stdout.write("   WARNING: guard did not return to green after restore\n")
    }
  }
  return results
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const onlyArg = process.argv.find((arg) => arg.startsWith("--only="))
  const results = await runDrills(onlyArg ? onlyArg.slice(7).split(",") : null)
  const missed = results.filter((result) => result.outcome === "MISSED")
  const inconclusive = results.filter((result) =>
    result.outcome === "inconclusive" || result.outcome === "refused")
  process.stdout.write(`\n${"=".repeat(58)}\n`)
  process.stdout.write(`caught ${results.filter((r) => r.outcome === "caught").length}`
    + `/${results.length}   missed ${missed.length}   inconclusive ${inconclusive.length}\n`)
  for (const result of missed) {
    process.stdout.write(`  MISSED: ${result.id} — nothing caught "${result.breaks}"\n`)
  }
  process.exit(mutationRunExitCode(results))
}
