import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { fileURLToPath, pathToFileURL } from "node:url"
import { resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { getEnvironment } from "../../lib/config/environment.ts"
import { planMutations } from "./agent-action-mutation-plan.mjs"
import { regressions } from "./agent-action-regression-cases.mjs"

const root = fileURLToPath(new URL("../../", import.meta.url))
const actions = ["runs.approve", "runs.cancel", "runs.question"]
const nativeTests = [
  "http::runs::action_routes::tests::export_agent_action_contracts",
  "http::runs::approve::tests::legacy_wire_is_the_precise_contracts_existing_projection",
  "http::runs::cancel::tests::cancel_declaration_matches_the_native_edge_and_message_projection",
  "http::runs::question::tests::policy_separates_counts_bytes_scalars_and_waits",
]
const positive = value => Number.isSafeInteger(value) && value > 0
function need(condition, reason) {
  if (!condition) throw new Error(reason)
}

function sameNames(found, wanted, label) {
  need(Array.isArray(found) && isDeepStrictEqual([...found].sort(), [...wanted].sort()), label)
}

function singleRecord(output, prefix) {
  const rows = output.split(/\r?\n/u).filter(line => line.startsWith(prefix))
  need(rows.length === 1, "expected one " + prefix.trim() + " record, found " + rows.length)
  return JSON.parse(rows[0].slice(prefix.length))
}

// Pinpoint one changed leaf without printing its contents or guessing which
// difference matters when several declarations have drifted together.
function singleNativeDifference(wire, saved) {
  const segments = []
  while (wire !== null && saved !== null && typeof wire === "object" && typeof saved === "object") {
    if (Array.isArray(wire) !== Array.isArray(saved)) return ""
    const keys = new Set([...Object.keys(wire), ...Object.keys(saved)])
    const changed = [...keys].filter(key => !isDeepStrictEqual(wire[key], saved[key]) ||
      Object.hasOwn(wire, key) !== Object.hasOwn(saved, key))
    if (changed.length !== 1) return ""
    const [key] = changed
    if (!Object.hasOwn(wire, key) || !Object.hasOwn(saved, key) || !/^[a-zA-Z0-9_.$-]+$/.test(key)) return ""
    segments.push(key)
    wire = wire[key]
    saved = saved[key]
  }
  if ((wire !== null && typeof wire === "object") || (saved !== null && typeof saved === "object")) return ""
  return segments.length ? " at /" + segments.join("/") : ""
}

export function verifyNative(output, source) {
  const wire = singleRecord(output, "CV_AGENT_ACTIONS_WIRE ")
  // Serial --nocapture emits the export marker between the test name and its result.
  const rows = output.split(/\r?\n/u).map(line => line.trimEnd()).filter(Boolean)
  const count = nativeTests.length
  need(rows.shift() === "running " + count + " tests", "native test inventory")
  const result = /^test result: ok\. (\d+) passed; 0 failed; 0 ignored; 0 measured; \d+ filtered out; finished in \d+(?:\.\d+)?s$/u.exec(rows.pop() ?? "")
  need(result?.[1] === String(count), "native tests missing, repeated or ignored")
  const marker = rows.findIndex(line => line.startsWith("CV_AGENT_ACTIONS_WIRE "))
  const owner = "test " + nativeTests[0] + " ..."
  need(marker > 0 && rows[marker - 1] === owner && rows[marker + 1] === "ok", "unconfirmed native export")
  rows.splice(marker - 1, 3, owner + " ok")
  sameNames(rows, nativeTests.map(name => "test " + name + " ... ok"), "native test names or results")
  sameNames(Object.keys(wire.operations), actions, "native actions missing or changed")
  const projection = JSON.parse(source)
  if (!isDeepStrictEqual(wire, projection)) {
    throw new Error("native declaration differs from contracts/agent-actions.json" + singleNativeDifference(wire, projection))
  }
  return wire
}

export function verifyBoundary(inventory, check) {
  need(inventory.ok === true && inventory.check === "operation-inventory", "operation inventory failed")
  const { linkedActions, globalCandidates, pilotDistinct } = inventory.summary
  sameNames(linkedActions, actions, "incomplete Studio links")
  need(positive(globalCandidates) && inventory.operations.length === globalCandidates &&
    pilotDistinct >= actions.length && pilotDistinct <= globalCandidates, "invalid coverage totals")
  need(check.ok === true && check.scope === "pilot" && positive(check.sourceFiles), "empty boundary check")
  need(Array.isArray(check.compilerIssues) && !check.compilerIssues.length, "boundary analysis incomplete")
  need(Array.isArray(check.pilot.problems) && !check.pilot.problems.length, "unverified reads in actions")
  sameNames(Object.keys(check.pilot.operations), actions, "missing boundary action")
  const count = check.global.jsonAssumptions.sites
  need(Number.isSafeInteger(count) && count >= 0, "missing application inventory")
  return { linked: linkedActions.length, globalCandidates, pilotDistinct, globalAssumptions: count }
}

export function verifyCases(report, expected, reasons) {
  need(expected.length > 0 && new Set(expected).size === expected.length, "empty or duplicate plan")
  need(report.ok === true && report.total === expected.length && report.detected === report.total &&
    report.invalid === 0 && report.missed === 0, "detected " + report.detected + "/" + expected.length)
  sameNames(report.cases.map(item => item.id), expected, "different cases from plan")
  for (const item of report.cases) {
    need(item.detected === true && typeof item.expected === "string" && item.expected.trim() &&
      item.expected === item.actual && item.expected === reasons.get(item.id), "wrong detection for " + item.id)
  }
  return report.total
}

const consumerCases = [
  ...actions.flatMap(id => [
    id + " preserves the wire fields and refuses each wrong input type before sending",
    id + " changes the request decision only after regenerating the validator",
    id + " changes the response decision only after regenerating the validator",
    id + " consumes each error, scope, terminal prefix, run bound and Stop target independently",
    id + " consumes protocol metadata and retains the complete command",
  ]),
  "a frozen run bound fails the changed decision with an intact data export",
  "ignoring a previously validated field changes the decision with the same declaration",
  "the emitted question request follows the exported vocabulary and both scalar id bounds",
  "format witnesses pass through the card reader before serialization of accepted content",
  "card and generated request agree on prepared text at the same per-field scalar boundary",
  "field name bytes and field count are checked before building a request",
  "each exported expression changes only its own form decision",
  "all admitted questions and choices survive owner, serialized answer and history",
]

const parityFamilies = [
  "approval", "reason", "projectCard", "offer", "formCard", "boundary", "definition", "followUp",
  "answers", "answerText", "live", "form", "stopPolicy", "stopSnapshot", "approvalState", "questionState",
  "cancelState", "redaction", "canonical",
]

export function verifyConsumerTests(output, expected) {
  const lines = output.split(/\r?\n/u)
  const count = expected.length
  need(positive(count) && new Set(expected).size === count, "invalid consumer inventory")
  const results = lines.filter(line => /^(?:not ok\b|ok\b|Bail out!)/u.test(line))
  const names = results.map((line, index) => {
    const header = "ok " + (index + 1) + " - "
    need(line.startsWith(header), "unexpected consumer result " + (index + 1))
    return line.slice(header.length)
  })
  sameNames(names, expected, "consumer test inventory")
  const summary = lines.filter(line => /^(?:\d+\.\.|# (?:tests|suites|pass|fail|cancelled|skipped|todo) )/u.test(line))
  sameNames(summary, ["1.." + count, "# tests " + count, "# suites 0", "# pass " + count, "# fail 0",
    "# cancelled 0", "# skipped 0", "# todo 0"], "incomplete consumer run")
  return count
}

export function verifyParity(output, expectedFamilies) {
  const row = singleRecord(output, "# CV_AGENT_ACTION_PARITY ")
  for (const [label, value] of [["pass", 2], ["fail", 0], ["skipped", 0], ["cancelled", 0], ["todo", 0]]) {
    const lines = output.split(/\r?\n/u).filter(line => line.startsWith("# " + label + " "))
    need(lines.length === 1 && lines[0] === "# " + label + " " + value, "invalid parity TAP " + label)
  }
  need(row.ok === true && positive(row.total) && row.total === row.compared &&
    row.total === row.fixed + row.generated && Array.isArray(row.mismatches) && !row.mismatches.length,
    "unverified native and Studio parity")
  if (expectedFamilies) {
    sameNames(Object.keys(row.families), expectedFamilies, "different parity families")
    need(positive(row.independent) && row.independent <= row.compared, "missing independent comparisons")
  }
  const counts = Object.values(row.families)
  need(counts.length && counts.every(f => positive(f.fixed) && positive(f.generated)), "empty parity family")
  for (const key of ["fixed", "generated"]) {
    need(counts.reduce((sum, family) => sum + family[key], 0) === row[key], "parity totals " + key)
  }
  return row.total
}

function run(binary, args) {
  const env = { ...getEnvironment() }
  // The verifier runs on the build host, including during cross compilation.
  delete env.CARGO_BUILD_TARGET
  const result = spawnSync(binary, args, { cwd: root, env, windowsHide: true, encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 })
  if (result.error || result.signal || result.status !== 0) {
    for (const stream of [result.stdout, result.stderr]) {
      if (stream) process.stderr.write(stream.slice(-1600) + "\n")
    }
    throw new Error(binary + " exit=" + (result.error?.code ?? result.signal ?? result.status))
  }
  return result.stdout
}

function main(argv) {
  const start = performance.now()
  let phase = "arguments"
  try {
    need(argv.length === 0 || (argv.length === 1 && argv[0] === "--full"), "unknown argument")
    const full = argv.length === 1
    const node = (...args) => run(process.execPath, args)
    const json = (file, ...args) => JSON.parse(node("scripts/contracts/" + file + ".mjs", ...args))
    phase = "native-export"
    const rust = run("cargo", ["test", "--offline", "--locked", "--manifest-path", "desktop/native/rust/Cargo.toml",
      "-p", "codevalanche-agent-runtime", "--lib", "--", "--exact", "--nocapture", "--test-threads=1",
      "--color", "never", "--format", "pretty", ...nativeTests])
    const wire = verifyNative(rust, readFileSync(resolve(root, "contracts/agent-actions.json"), "utf8"))
    phase = "message-contract"
    node("scripts/contracts/generate-message-contract.mjs", "--check")
    phase = "desktop-host"
    node("scripts/contracts/generate-desktop-host.mjs", "--check")
    phase = "inventory"
    const inventory = json("operation-inventory", "--require-actions")
    phase = "boundary"
    const summary = verifyBoundary(inventory, json("check-boundary", "--pilot"))
    phase = "wire-constants"
    node("scripts/contracts/generate-wire-constants.mjs", "--check")
    phase = "wire-consumers"
    node("--test", "--test-reporter=tap", "tests/automations/automation-form-limits.test.mts",
      "tests/contracts/workspace-text-limits.test.mts", "tests/shared/new-file-title-limit.test.mts",
      "tests/git/pull-request-form-limits.test.mts", "tests/codevalanche-composer-steer-follow-up-chain.test.mts",
      "tests/shared/codevalanche-page-comment-emoji.test.mts", "tests/shared/codevalanche-page-comment-turn.test.mts")
    phase = "regressions"
    summary.regressions = verifyCases(json("agent-action-regressions"), regressions.map(item => item.id),
      new Map(regressions.map(item => [item.id, item.expected])))
    if (full) {
      phase = "mutations"
      const names = actions.flatMap(id => planMutations(id, wire.operations[id]).map(item => item.id))
      summary.detected = verifyCases(json("agent-action-mutations"), names,
        new Map(names.map(name => [name, "drift:" + name])))
      phase = "consumers"
      summary.consumers = verifyConsumerTests(node("--test", "--test-concurrency=1", "--test-reporter=tap",
        "tests/contracts/agent-action-consumption.test.mjs",
        "tests/contracts/agent-actions-question-integration.test.mjs"), consumerCases)
      phase = "parity"
      summary.compared = verifyParity(node("--test", "--test-reporter=tap",
        "tests/contracts/agent-action-parity.test.mjs"), parityFamilies)
    }
    console.log(JSON.stringify({ ok: true, full, ...summary, elapsedMs: Math.round(performance.now() - start) }))
  } catch (error) {
    const reason = String(error.message).split(/\r?\n/u)[0].slice(0, 240)
    console.error("OPRIT agent-actions " + phase + " " + reason)
    process.exitCode = 1
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) main(process.argv.slice(2))
