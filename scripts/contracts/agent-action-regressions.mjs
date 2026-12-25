import { readFileSync } from "node:fs"
import { registerHooks, stripTypeScriptTypes } from "node:module"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { regressions } from "./agent-action-regression-cases.mjs"

let sequence = 0

// Only replace the selected module. Preserve its URL directory for relative
// imports and give each observation its own ESM cache key, including controls.
async function observeSource(row, source) {
  const url = new URL("../../" + row.file, import.meta.url)
  url.searchParams.set("observation", String(++sequence))
  const code = stripTypeScriptTypes(source)
  let hits = 0
  const hook = registerHooks({
    load(target, context, nextLoad) {
      if (target !== url.href) return nextLoad(target, context)
      hits++
      return { format: "module", source: code, shortCircuit: true }
    },
  })
  try {
    const consumer = await import(url.href)
    if (hits !== 1) throw new Error("module substitution failed")
    return await row.observe(consumer)
  } finally {
    hook.deregister()
  }
}

export function changeOnce(source, before, after) {
  if (typeof before !== "string" || !before || typeof after !== "string" || before === after) return null
  const start = source.indexOf(before)
  if (start < 0 || source.indexOf(before, start + 1) !== -1) return null
  return source.slice(0, start) + after + source.slice(start + before.length)
}

export async function evaluateRegression(row, source, observe = observeSource) {
  const { id, expected, before, after } = row
  const verdict = (actual, detected = false, invalid = false) => ({ id, expected, actual, detected, invalid })
  const fail = reason => verdict(reason, false, true)
  let phase = "control"
  try {
    const control = await observe(row, source)
    if (control !== null) return fail("control:" + control)
    const changed = changeOnce(source, before, after)
    if (changed === null) return fail("edit-not-unique-or-unchanged")
    phase = "mutation"
    const outcome = await observe(row, changed)
    phase = "recheck"
    const recheck = await observe(row, source)
    if (recheck !== null) return fail("recheck:" + recheck)
    if (outcome === null) return verdict("accepted")
    if (typeof outcome !== "string" || !outcome) return fail("invalid-observation")
    return verdict(outcome, outcome === expected)
  } catch (error) {
    // Infrastructure failures and unrelated assertions never prove rejection.
    return fail(phase + (error?.code === "ERR_ASSERTION" ? ":unexpected-result" : ":execution-error"))
  }
}

async function runRegressions() {
  const cases = []
  const ids = new Set()
  const edits = new Set()
  for (const row of regressions) {
    const { id, expected, file, before, after } = row
    const key = JSON.stringify([file, before, after])
    const invalid = actual => cases.push({ id, expected, actual, detected: false, invalid: true })
    if (!id || !expected || ids.has(id) || edits.has(key)) {
      invalid("invalid-or-duplicate-case")
      continue
    }
    ids.add(id)
    edits.add(key)
    try {
      const source = readFileSync(new URL("../../" + file, import.meta.url), "utf8")
      cases.push(await evaluateRegression(row, source))
    } catch {
      invalid("source-unavailable")
    }
  }
  const total = cases.length
  const detected = cases.filter(row => row.detected).length
  const invalid = cases.filter(row => row.invalid).length
  const missed = total - detected - invalid
  const ok = total === 6 && detected === total && invalid === 0 && missed === 0
  return { ok, total, detected, missed, invalid,
    cases: cases.map(({ id, expected, actual, detected }) => ({ id, expected, actual, detected })) }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = await runRegressions()
  console.log(JSON.stringify(report))
  process.exitCode = report.ok ? 0 : report.invalid || report.total !== 6 ? 2 : 1
}
