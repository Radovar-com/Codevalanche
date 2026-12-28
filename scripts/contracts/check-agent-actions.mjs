import { verifyReactionExport } from "./generate-message-reactions.mjs"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { fileURLToPath, pathToFileURL } from "node:url"
import { resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { rustEnvironment } from "../rust-toolchain.mjs"
import { literalTest, verifyLiteralMatches } from "./search-match-parity.mjs"
import { tauriRegistry } from "./operation-inventory-tauri.mjs"
import { checkReplyExports } from "./native-reply-exports.mjs"
import { sampleCases } from "./native-sample-cases.mjs"
import { replayTests, writerTests, verifyExportTests, verifyWriterTests } from "./native-writer-gate.mjs"
import { verifyActionOwnerEvidence } from "./operation-inventory.mjs"
import { hasSubscriptionEvidence } from "./desktop-host-subscriptions.mjs"
import { verifyDesktopMutations } from "./desktop-host-mutation-plan.mjs"
import { messageOperations, nativeMessageDeclarations } from "./message-operations.mjs"
import { planMutations } from "./agent-action-mutation-plan.mjs"
import { regressions } from "./agent-action-regression-cases.mjs"
import { messageConsumerCases } from "./agent-message-consumer-cases.mjs"
import { linkMessageConsumers } from "./message-consumer-links.mjs"

const root = fileURLToPath(new URL("../../", import.meta.url))
const actions = ["runs.approve", "runs.cancel", "runs.question"]
const nativeTests = [
  "http::runs::action_routes::tests::export_agent_action_contracts",
  "http::runs::approve::tests::legacy_wire_is_the_precise_contracts_existing_projection",
  "http::runs::cancel::tests::cancel_declaration_matches_the_native_edge_and_message_projection",
  "http::runs::question::tests::policy_separates_counts_bytes_scalars_and_waits",
  "http::runs::approve::tests::approval_terminal_owner_code_is_distinct_from_the_prefix",
  "http::runs::cancel::tests::cancel_issue_catalog_matches_the_real_edge",
  "http::runs::question::tests::question_reader_failures_are_declared_before_dispatch",
  "http::runs::action_routes::tests::declarations_cannot_omit_a_wire_or_policy_section",
  "http::runs::action_routes::tests::action_wire_projection_matches_the_existing_message_contract",
  "http::runs::action_routes::tests::a_new_or_replaced_native_route_requires_a_declaration",
  "http::runs::start::contract::start_body_matches_the_native_parser",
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
  const { messages, actionOwners, ...wire } = singleRecord(output, "CV_AGENT_ACTIONS_WIRE ")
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
  const expected = nativeMessageDeclarations(file => readFileSync(resolve(root, file), "utf8").replaceAll("\r", ""))
  if (!isDeepStrictEqual(messages, expected)) {
    throw new Error("native message declaration mismatch" + singleNativeDifference(messages, expected))
  }
  verifyActionOwnerEvidence({ source: "CV_AGENT_ACTIONS_WIRE", operations: wire.operations, actionOwners }, wire.operations)
  return wire
}

function extractNativeActionEvidence(output, wire) {
  const { actionOwners } = singleRecord(output, "CV_AGENT_ACTIONS_WIRE ")
  const evidence = { source: "CV_AGENT_ACTIONS_WIRE", operations: wire.operations, actionOwners }
  verifyActionOwnerEvidence(evidence, wire.operations)
  return evidence
}

// Count gaps rather than paths: migrating an operation never needs a waiver,
// and adding a fully projected command does not consume any legacy budget.
// Web Remote reads the companion catalog. Move this existing gap to the UI
// column without increasing either combined ceiling or claiming a projection.
const unresolvedHttp = 31
const remaining = {
  unresolvedNativePairs: unresolvedHttp,
  httpWithoutProjection: 276 + 31 - unresolvedHttp, httpWithoutScreen: 252 + 31 - unresolvedHttp,
  commandsWithoutSignature: 18, unknownRequestEnvelope: 11, unknownRequest: 11, unknownResponse: 21,
  unprojectedSubscriptions: 4, unprojectedWindowEvents: 0,
}

export function verifyOperationGaps({ operations, outside, summary }) {
  const count = (kind, matches) => operations.filter(row => row.transport === kind && matches(row)).length
  const gaps = {
    unresolvedNativePairs: outside.filter(row => row.transport === "http").length,
    httpWithoutProjection: count("http", row => !row.actionProjection),
    httpWithoutScreen: count("http", row => !row.screen),
    commandsWithoutSignature: count("tauri", row => !row.signature),
    unknownRequestEnvelope: count("tauri", row => row.signature?.opaqueRequestEnvelope),
    unknownRequest: count("tauri", row => row.signature?.request === "unknown"),
    unknownResponse: count("tauri", row => row.signature?.response === "unknown"),
    unprojectedSubscriptions: count("subscription", row => !hasSubscriptionEvidence(row)),
    unprojectedWindowEvents: count("window-event", row => {
      const event = row.signature
      if (event?.kind !== "generated-window-event" || row.id !== "dom:" + event.name
        || !event.file || !event.listener || !row.native?.length || !row.witnesses?.length) return true
      if (event.listener === "onDesktopCloseRequest") return event.event !== "Event" || event.detail !== "absent"
        || event.target !== "MAIN_STUDIO_LABEL" || event.payload !== "none"
      if (event.event !== "CustomEvent" || event.detail !== "null") return true
      if (event.listener === "onQuickAskShown") return event.target !== "QUICK_ASK_LABEL" || event.payload !== "none"
      return event.listener !== "onDesktopInbox" || event.target !== "MAIN_STUDIO_LABEL" || !event.payload?.queue
        || event.payload.variants?.length !== 5 || !(event.payload.quickAskScalars > 0)
        || !(event.payload.terminalScalars > 0) || !(event.payload.terminalIdBytes > 0)
    }),
  }
  sameNames(Object.keys(gaps), Object.keys(remaining), "missing operation counters")
  for (const [name, total] of Object.entries(gaps)) {
    need(total <= remaining[name], name + ": " + total + " exceeds " + remaining[name])
    if (Object.hasOwn(summary, name)) need(summary[name] === total, "inconsistent " + name)
  }
  if (operations.some(row => row.transport === "http")) {
    const catalog = operations.filter(row => row.transport === "http" && row.id === "GET /api/codevalanche-desktop/agent/companion")
    need(catalog.length === 1 && catalog[0].explicitUi &&
      ["web-remote/ui/WebRemoteApp.tsx", "web-remote/textDelta.mjs"].every(file =>
        catalog[0].witnesses?.some(site => site.file === file && site.line > 0)), "missing companion UI witness")
  }
  const windows = operations.filter(row => row.transport === "window-event")
  need(windows.length === 3 && new Set(windows.map(row => row.signature.listener)).size === 3
    && new Set(windows.map(row => row.id)).size === 3, "missing or repeated window event")
  const streams = operations.filter(row => row.transport === "subscription")
  need(streams.length === summary.subscriptions && new Set(streams.map(row => row.methodName)).size === streams.length
    && new Set(streams.map(row => row.id)).size === streams.length && streams.every(row => !row.signature || hasSubscriptionEvidence(row)),
    "invalid subscription evidence or repeated subscription")
  // A consistent count cannot prove that the claimed inputs match this checkout.
  const signals = tauriRegistry(file => readFileSync(resolve(root, file), "utf8").replaceAll("\r", ""))
    .filter(row => row.transport === "window-event" || row.transport === "subscription")
  const reported = new Map([...windows, ...streams].map(row => [row.id, row]))
  need(reported.size === signals.length, "incomplete event evidence")
  for (const signal of signals) {
    const row = reported.get(signal.id)
    need(row && Object.keys(signal).every(key => isDeepStrictEqual(row[key], signal[key])) &&
      isDeepStrictEqual(row.signature, signal.signature), "mismatched event evidence for " + signal.id)
  }
  return gaps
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
  const count = check.global.jsonAssumptions?.sites
  need(Number.isSafeInteger(count) && count >= 0 && count <= 159,
    "JSON assumption count missing or above budget: " + count)
  const aliasedJsonAssertions = check.global.aliasedJsonAssertions?.sites
  need(Number.isSafeInteger(aliasedJsonAssertions) && aliasedJsonAssertions >= 0 && aliasedJsonAssertions <= 8,
    "aliased JSON assertion count missing or above budget: " + aliasedJsonAssertions)
  const directJsonAssertions = check.global.directJsonAssertions?.sites
  need(Number.isSafeInteger(directJsonAssertions) && directJsonAssertions >= 0 && directJsonAssertions <= 58,
    "direct JSON assertion count missing or above budget: " + directJsonAssertions)
  const typedJsonReads = check.global.typedJsonReads?.sites
  need(Number.isSafeInteger(typedJsonReads) && typedJsonReads >= 0 && typedJsonReads <= 1,
    "typed JSON read count missing or above budget: " + typedJsonReads)
  const assignedJsonReads = check.global.assignedJsonReads?.sites
  need(Number.isSafeInteger(assignedJsonReads) && assignedJsonReads >= 0 && assignedJsonReads <= 3,
    "assigned JSON read count missing or above budget: " + assignedJsonReads)
  return { linked: linkedActions.length, globalCandidates, pilotDistinct, globalAssumptions: count,
    directJsonAssertions, aliasedJsonAssertions, typedJsonReads, assignedJsonReads }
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
  "all admitted questions and choices survive serialized answer and history",
]

const parityFamilies = [
  "approval", "reason", "projectCard", "offer", "formCard", "boundary", "definition", "followUp",
  "answers", "answerText", "live", "form", "stopPolicy", "stopSnapshot", "approvalState", "questionState",
  "cancelState", "redaction", "canonical", "sessionCommand", "providerText",
  "peerLink", "peerReference", "peerHeading", "pasteAttachment", "pasteTurn",
]

// Includes the two nested protocol matrices. Keep their plans, positions
// and child names: changing only a top-level count cannot prove these cases.
export function verifyCompatibilityTests(output) {
  const cases = JSON.parse(readFileSync(resolve(root, "tests/contracts/agent-actions-compatibility.json"), "utf8"))
  need(cases.filter(row => /^ *ok /u.test(row)).length === 111, "action compatibility inventory")
  const rows = output.split(/\r?\n/u).filter(row => /^\s*(?:not ok\b|ok\b|Bail out!|\d+\.\.)/u.test(row))
  need(isDeepStrictEqual(rows, cases), "action compatibility results")
  const summary = output.split(/\r?\n/u).filter(row => /^# (?:tests|suites|pass|fail|cancelled|skipped|todo) /u.test(row))
  sameNames(summary, ["# tests 111", "# suites 0", "# pass 111", "# fail 0", "# cancelled 0", "# skipped 0", "# todo 0"],
    "incomplete action compatibility run")
  return 111
}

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

// A replacement test cannot stand in for a known consumer regression.
const requiredWireCases = [
  "compiled conversation slices keep older pages and reject a partial HTTP status",
  "compiled conversation list receipts reject damaged pagination and retain good rows",
  "compiled create and fork readers retain the historical 200 but reject 202",
  "compiled update and erase distinguish missing historical fields from invalid data",
  "compiled conversation search fields govern the actual workspace page walk",
  "compiled activity reads and writes keep revision ownership and conflict details",
  "compiled append distinguishes an empty replay from a foreign or incomplete acknowledgement",
  "compiled remove_runs accepts zero and rejects ambiguous success on the Studio delete path",
  "historical rows survive a foreign sibling without crossing the selected thread",
  "legacy append replays and removals cannot confirm another workspace or conversation",
  "a reaction without its time or from another chat cannot prove a scoped HTTP save",
  "a completed reaction step refreshes the current run once",
  "reaction provider keeps the last list on ambiguous or foreign GET",
  "reaction provider projects good rows without leaking excerpts or coercing emoji keys",
  "reaction provider confirms only the requested user PATCH and restores refused removals",
  "reaction provider cannot use another target, actor or emoji as a save receipt",
  "reaction provider serializes opposite clicks and refreshes after the queue",
  "reaction provider rejects an invalid identity before dispatch and budgets Unicode scalars",
  "reaction provider drops replies and callbacks from a previous conversation",
  "Rust reaction request, result, capacity and Unicode identity govern the generated reader",
  "diagnostic export never saves a provisional archive or trusts an unrelated refusal code",
  "diagnostic export checks every native member including statuses and refusal issues",
  ...messageConsumerCases,
  "reader evidence requires every native sample, member mode and status",
  "a refusal cannot become an acknowledgement through a field or status mutation",
  "the native writer export is bound to the named test and both compatibility cases",
  "a snapshot detail requires changedPaths and files",
  "historical restore reports retain readable checks without claiming success",
  "a partial legacy folder retains its readable file and marks the listing incomplete",
  "file replies distinguish templates, empty content, omitted text and binary moves",
  "the native writers gate rejects substitutions, duplicate and ignored results",
  "the native replay gate rejects substitutions, duplicate and ignored results",
  "the native reply projection requires every owner and every typed response",
  "generate the three actions from confirmed Rust values independently of JSON key order",
  "missing, duplicate, replaced, and incomplete native owner declarations are rejected",
  "Studio Stop client emits the exact shared wire payloads and preserves normalization",
  "Companion bridge normalizes legacy phone Stop bodies into native-accepted wire payloads",
  "Shared wire matrix records agreement and observable differences across Studio and browser bridge",
  "Mathematically integral JSON floats normalize to the same viewSeq in JS as in Rust",
  "the native export includes all additional message declarations, including policy",
  "DesktopHost checks both cells of every eligible Studio command independently of Rust probes",
  "the inactive window material command still has the Rust request vocabulary",
  "window material refuses at native invoke and the disabled Studio setter exposes no receipt",
  "tab openings keep the Rust pixel limits, identity and whole layout through the Studio adapter",
  "tab opening routes, units and each Rust bound have independent witnesses",
  "boot detail and receipts follow the Rust rules through the Studio adapter",
  "boot command drift cannot silently change units, transport or receipt",
  "synchronization identifies the exact DesktopHost row and side without running edited TypeScript",
  "DesktopHost rejects absent, duplicated, exchanged and falsely credited mutations even at the same total",
  "a long reply with emoji that the host kept is shown, by the host's own count",
  "visual files use the exact raw POST, byte cap and cancellation from Rust",
  "visual receipts match both native and legacy readers and reject contradictory replies",
  "visual picker keeps a good selection through a failed upload and only saves a valid retry",
  "visual projection detects changed native routes, receipts, limits and identifiers",
  "a picture saved as .jfif is sent under a name the engine keeps",
  "generated replacement plan preserves the exact native plan and apply digest in their original key order",
  "generated replacement fields, refusal codes and scalar limits follow the native POST owner",
  "a quoted file name in a diff is read as the real name",
  "a relative link to a file with a space, a diacritic or a special sign asks for the file's real name",
  "activity readers count UTF-16 units at both sides of each boundary",
  "browser handoff sends exactly the native hold and release actions",
  "changes and restore keep the write budget beyond individual Git commands",
  "every audio or video extension in chat has a native response of the same kind",
  "every usage limit the engine ends a run with offers another model and the local one",
  "file titles have an independent native limit and the path keeps its existing behavior",
  "long prose containing a label stays readable with the native assignment budget",
  "merge_undo: the page is still there when five slow hooks end",
  "on Linux two folders that differ by letter case are both shown, offered and kept",
  "only definite actor refusals are safe to queue again",
  "project registration, renaming and duplicate suffixes share the native name limit",
  "pull request fields and generated suggestions use the native UTF-16 limits",
  "queued display and references trim the same whitespace at dispatch and admission",
  "redaction patterns declare ASCII word boundaries explicitly",
  "snapshot record and index keys agree with both Studio readers",
  "start_plan: the page is still there when the engine gives up on a silent remote and starts the agents",
  "automation query keys follow the native projection without conflating repeated roots",
  "automation inputs reject lost native bindings and propagate supported key changes",
  "all five Studio automation transports retain resolvable route ownership",
  "automation envelopes keep the exact draft, optional project and explicit retry decision",
  "the automation form takes as long a name and description as the engine, new and edited",
  "the goal client reports a changed goal only on the native conflict status",
  "the project batch size follows the active root count check",
  "the scheduled-task card shows the runs the engine will make, also where the clock law changed",
  "the turn proof accepts ordinary titles and rejects every direction override used by the engine",
]

export function verifyWireTests(output, minimum, required = requiredWireCases) {
  const names = [...output.matchAll(/^ok \d+ - (.+)$/gmu)].map(match => match[1])
  need(positive(minimum) && names.length >= minimum, "missing wire consumer cases")
  need(Array.isArray(required) && required.length && new Set(required).size === required.length, "invalid required wire cases")
  const actual = new Set(names)
  for (const name of required) need(actual.has(name), "missing required wire case: " + name)
  return verifyConsumerTests(output, names)
}

export function verifyMessageMutations(output, declarations) {
  const planned = Object.keys(declarations)
  // The producers emit one JSON.stringify object per TAP diagnostic. Read
  // every such object before inspecting its keys, including reordered edits.
  const reports = output.split(/\r?\n/u).filter(line => /^\s*#\s*\{/u.test(line)).map(line => {
    const source = line.replace(/^\s*#\s*/u, "")
    const report = JSON.parse(source)
    need(JSON.stringify(report) === source, "duplicate key or noncanonical mutation record")
    sameNames(Object.keys(report), ["operation", "total", "refused", "changed"], "unexpected mutation fields")
    return report
  })
  need(planned.length, "no message operations")
  sameNames(reports.map(row => row.operation), planned, "missing or repeated message mutation report")
  let total = 0
  for (const { operation, changed, refused, total: count } of reports) {
    const expected = planMutations(operation, declarations[operation]).map(item => item.id)
    need(positive(count) && count === expected.length && Array.isArray(changed) && Array.isArray(refused),
      "incomplete mutation report: " + operation)
    sameNames([...changed, ...refused], expected, "missing or repeated mutation: " + operation)
    total += count
  }
  return total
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

// The index lowers one BMP scalar at a time. Export its entire changed
// alphabet instead of relying on the renderer's Unicode/ICU version.
export function renderSearchFold(output) {
  const pairs = singleRecord(output, "CV_STUDIO_SEARCH_FOLD ")
  const lines = output.split(/\r?\n/u).map(line => line.trimEnd()).filter(Boolean)
  const marker = lines.findIndex(line => line.startsWith("CV_STUDIO_SEARCH_FOLD "))
  need(lines[marker - 2] === "running 1 test" && lines[marker - 1] === "test fold::tests::export_studio_search_fold ..." &&
    lines[marker + 1] === "ok" && lines[marker + 2]?.startsWith("test result: ok. 1 passed; 0 failed; 0 ignored;"),
    "unconfirmed native search fold")
  need(Array.isArray(pairs) && pairs.length > 0, "missing native search pairs")
  const bmp = n => Number.isSafeInteger(n) && n >= 0 && n <= 0xffff && !(n >= 0xd800 && n <= 0xdfff)
  let previous = -1
  const table = pairs.map(pair => {
    need(Array.isArray(pair) && pair.length === 2 && pair.every(bmp) && pair[0] !== pair[1] && pair[0] > previous,
      "invalid native search pair")
    previous = pair[0]
    return String.fromCharCode(...pair)
  }).join("")
  return "// Search fold table for codevalanche-index-core. Regenerate with renderSearchFold.\n" +
    "export const workspaceSearchFoldPairs: string = " + JSON.stringify(table) + "\n"
}

function run(binary, args, input = null, tauri = false) {
  const env = rustEnvironment()
  // The verifier runs on the build host, including during cross compilation.
  delete env.CARGO_BUILD_TARGET
  delete env.UPDATE_PTY_WIRE
  if (tauri) env.PRINT_SHELL_REPLIES = "1"
  const result = spawnSync(binary, args, { cwd: tauri ? resolve(root, "desktop/src-tauri") : root, env, windowsHide: true, encoding: "utf8",
    input: input ?? undefined,
    stdio: [input === null ? "ignore" : "pipe", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 })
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
    const requireExport = (owner, marker, names, generator, flag) => {
      const stdout = run("cargo", ["test", "--offline", "--locked", "--manifest-path", "desktop/native/rust/Cargo.toml",
        "-p", owner, "--lib", "--", "--exact", "--nocapture", "--test-threads=1",
        "--color", "never", "--format", "pretty", ...names])
      verifyExportTests(stdout, names, marker)
      run(process.execPath, ["scripts/contracts/" + generator + ".mjs", flag, "--check"], stdout)
    }
    const json = (file, ...args) => JSON.parse(node("scripts/contracts/" + file + ".mjs", ...args))
    // Seconds, before any build: a generated file left behind its Rust owner stops everything after it.
    phase = "generated"
    node("scripts/contracts/check-generated.mjs")
    phase = "reply-key-links"
    node("scripts/contracts/reply-key-links.mjs")
    phase = "wire-facts"
    node("scripts/contracts/wire-facts.mjs")
    phase = "limit-readings"
    node("scripts/contracts/limit-readings.mjs")
    phase = "operation-replies"
    node("scripts/contracts/operation-replies.mjs")
    phase = "native-export"
    const rust = run("cargo", ["test", "--offline", "--locked", "--manifest-path", "desktop/native/rust/Cargo.toml",
      "-p", "codevalanche-agent-runtime", "--lib", "--", "--exact", "--nocapture", "--test-threads=1",
      "--color", "never", "--format", "pretty", ...nativeTests])
    const wire = verifyNative(rust, readFileSync(resolve(root, "contracts/agent-actions.json"), "utf8"))
    const nativeActions = extractNativeActionEvidence(rust, wire)
    phase = "native-writers"
    const receipts = (target, names) => verifyWriterTests(run("cargo", [
      "test", "--offline", "--locked", "--manifest-path", "desktop/native/rust/Cargo.toml",
      "-p", "codevalanche-agent-runtime", ...target, "--", "--exact", "--test-threads=1",
      "--color", "never", "--format", "pretty", ...names,
    ]), names)
    const writerCount = receipts(["--lib"], writerTests)
    const replayCount = full ? receipts(["--test", "http_action_receipt_replay"], replayTests) : null
    phase = "native-reader-replay"
    const samples = run("cargo", ["test", "--offline", "--locked", "--manifest-path", "desktop/native/rust/Cargo.toml",
      "-p", "codevalanche-agent-runtime", "--lib", "--", "--exact", "--nocapture", "--test-threads=1",
      "--color", "never", "--format", "pretty", ...sampleCases.map(item => item.test)])
    const readers = JSON.parse(run(process.execPath, ["tests/contracts/native-readers/replay.mjs"], samples))
    sameNames(Object.keys(readers), sampleCases.map(item => item.id), "native reader inventory")
    for (const { id, count, mutations, maximumAccepted } of sampleCases) {
      const row = readers[id]
      const totals = [row.accepted, row.refusal, row.invalid]
      need(row.originals === count && row.mutations === mutations && row.accepted <= maximumAccepted &&
        totals.every(n => Number.isSafeInteger(n) && n >= 0) &&
        totals.reduce((a, b) => a + b) === mutations, "native reader results for " + id)
    }
    phase = "route-compilation"
    node("scripts/contracts/check-route-build.mjs")
    phase = "search-fold"
    const fold = run("cargo", ["test", "--offline", "--locked", "--manifest-path", "desktop/native/rust/Cargo.toml",
      "-p", "codevalanche-index-core", "--lib", "--", "--exact", "--nocapture", "--test-threads=1",
      "--color", "never", "--format", "pretty", "fold::tests::export_studio_search_fold"])
    const recorded = readFileSync(resolve(root, "lib/generated/contracts/workspace-routes/search-fold.ts"), "utf8")
    need(renderSearchFold(fold) === recorded.replaceAll("\r\n", "\n"), "stale Studio search fold")
    phase = "message-contract"
    node("scripts/contracts/generate-message-contract.mjs", "--check")
    phase = "desktop-host"
    node("scripts/contracts/generate-desktop-host.mjs", "--check")
    phase = "pr-feed"
    void (verifyWireTests(node("--test", "--test-concurrency=1", "--test-reporter=tap",
      "tests/contracts/pr-feed.test.mts"), 7, [
      "PR refusals keep the ignored paths and retain the refusal code even if paths are damaged",
      "PR panel retains valid neighbours and signals incomplete reads",
      "PR watch reads and writes reject the wrong workspace or request",
      "PR publication matches the reviewed change and keeps failed rollback evidence",
      "PR detail verifies the native check summary without losing readable comments",
      "PR feed refuses invalid envelopes and contradictory counts",
      "PR native field changes fail generation and enum or bound changes alter output",
    ]))
    phase = "git-reads"
    node("scripts/contracts/generate-git-reads.mjs", "--check")
    void verifyWireTests(node("--test", "--test-concurrency=1", "--test-reporter=tap",
      "tests/contracts/pr-publication.test.mts"), 6, [
      "publication refusal attributes a changed version only to the same pull request",
      "publication comment rejects a contradictory acknowledgement",
      "publication merge separates confirmation from optional branch synchronization",
      "publication merge uses the generated workspace choices and default",
      "publication proof validates commit creation and statistics evidence",
      "publication schemas track Git and provider owners",
    ])
    phase = "archive-reads"
    node("scripts/contracts/generate-archive-reads.mjs", "--check")
    phase = "activity-replies"
    node("scripts/contracts/generate-activity-replies.mjs", "--check")
    phase = "automation-reads"
    node("scripts/contracts/generate-automation-reads.mjs", "--check")
    phase = "automation-replies"
    const automations = run("cargo", ["test", "--offline", "--locked", "--manifest-path", "desktop/native/rust/Cargo.toml",
      "-p", "codevalanche-automations-domain", "--lib", "--", "--exact", "--nocapture", "--test-threads=1", "--color", "never",
      "reply::tests::export_automation_response_contract", "reply::tests::verify_automation_reply_writers"])
    need(/^test result: ok\. 2 passed;/mu.test(automations), "automation reply tests did not run")
    run(process.execPath, ["scripts/contracts/generate-automation-reads.mjs", "--check", "--from-stdin"],
      /CV_AUTOMATION_RESPONSES (.+)/u.exec(automations)?.[1] ?? "")
    phase = "project-commands"
    node("scripts/contracts/generate-project-commands.mjs", "--check")
    phase = "project-settings-export"
    const projectNative = [
      "views::card_tests::export_public_project_settings_and_owner_receipt",
      "views::card_tests::public_project_settings_and_owner_receipt_match_studio",
      "controls::tests::settings_autonomy_and_data_policy_check_their_revisions",
    ]
    const projectSettingsNative = verifyWriterTests(run("cargo", [
      "test", "--offline", "--locked", "--manifest-path", "desktop/native/rust/Cargo.toml",
      "-p", "codevalanche-missions", "--lib", "--", "--exact", "--test-threads=1",
      "--color", "never", "--format", "pretty", ...projectNative,
    ]), projectNative)
    node("scripts/contracts/generate-project-settings.mjs", "--check")
    phase = "project-views"
    node("scripts/contracts/generate-project-views.mjs", "--check")
    phase = "diagnostic-preview"
    node("scripts/contracts/generate-diagnostic-preview.mjs", "--check")
    phase = "neural-replies"
    phase = "cv-voice-replies"
    requireExport("codevalanche-conversations", "CV_VOICE_REPLIES", [
      "voice::replies::probe::export_voice_replies",
      "voice::replies::probe::activity_writers",
      "voice::replies::probe::dialogue_writers",
      "voice::replies::probe::dictation_writers",
      "voice::replies::probe::engine_writers",
      "voice::replies::probe::natural_writers",
      "voice::replies::probe::shell_writers",
    ], "render-voice-replies", "--from-stdin")
    node("scripts/contracts/generate-neural-replies.mjs", "--check")
    phase = "transfer-replies"
    node("scripts/contracts/generate-transfer-replies.mjs", "--check")
    phase = "chat-replies"
    node("scripts/contracts/generate-chat-replies.mjs", "--check")
    phase = "cv-conversation-replies"
    requireExport("codevalanche-conversations", "CV_CONVERSATION_REPLIES", [
      "conversation_http::wire::tests::export_conversation_replies",
      "conversation_http::wire::tests::legacy_text_and_null_cursors_remain_lossless",
      "conversation_http::wire::tests::older_conflicts_and_unpaired_slice_text_stay_on_the_wire",
    ], "generate-conversation-http", "--from-stdin")
    phase = "message-reactions"
    verifyReactionExport(run("cargo", ["test", "--offline", "--locked", "--manifest-path", "desktop/native/rust/Cargo.toml",
      "-p", "codevalanche-conversations", "--lib", "--", "--exact", "--nocapture", "--test-threads=1",
      "--color", "never", "--format", "pretty", "reactions::wire::tests::export_message_reactions"]))
    phase = "conversation-report"
    node("scripts/contracts/generate-conversation-report.mjs", "--check")
    phase = "project-reads"
    node("scripts/contracts/generate-project-reads.mjs", "--check")
    phase = "cv-files-contract"
    requireExport("codevalanche-projects", "CV_FILES_CONTRACT", [
      "files::reply::tests::file_snapshot_http_writers",
      "files::reply::tests::historical_snapshot_and_copy_decorations_survive",
      "files::reply::tests::public_error_codes_still_depend_on_route_and_method",
    ], "generate-project-reads", "--file-replies-from-stdin")
    phase = "cv-registry-wire"
    requireExport("codevalanche-projects", "CV_REGISTRY_WIRE", [
      "files::reply::tests::registry_replies_export",
    ], "generate-project-reads", "--registry-from-stdin")
    phase = "old-data"
    const oldData = (owner, target, name) => {
      const log = run("cargo", ["test", "--offline", "--locked", "--manifest-path", "desktop/native/rust/Cargo.toml",
        "-p", owner, ...target, "--", "--exact", "--nocapture", "--test-threads=1", "--color", "never", "--format", "pretty", name])
      need(/^test result: ok\. 1 passed; 0 failed;/mu.test(log), "old data replies did not run: " + owner)
      return log
    }
    run(process.execPath, ["scripts/contracts/check-old-data.mjs"],
      oldData("codevalanche-conversations", ["--test", "screen_route_shapes"], "old_data::old_data_replies_export") +
      oldData("codevalanche-ai-connections", ["--features", "connections", "--test", "imported_server_names"], "old_server_names_export"))
    node("scripts/contracts/generate-harness-catalog.mjs", "--check")
    verifyWireTests(node("--test", "--test-concurrency=1", "--test-reporter=tap",
      "tests/contracts/project-reads.test.mts", "tests/contracts/project-actions.test.mts"), 17, [
      "project tasks require an owned reservation before the second request",
      "project tasks reject a reply for another project or task",
      "project sidebar refuses another project rename and deletion receipts",
      "project sidebar read and archive preserve only unambiguous in-scope chats",
      "project fork navigation ignores a foreign conversation and a repeated source",
      "project receipts fail closed on invalid HTTP and JSON without losing older acknowledgements",
      "project restoration keeps refusal details and distinguishes invalid directories from empty ones",
      "project read activity limits count code points and keep explicit null order",
      "project actions track Rust receipt fields vocabulary and limits",
      "project action consumers await their generated readers without parsing raw bodies",
      "project speculation accepts archived choices and older summaries",
      "project speculation rejects mixed owners and ambiguous lists without consuming loader data",
      "project speculation rejects malformed selection and applies the native UTF16 bound",
      "project library preserves good neighbors and marks incomplete results",
      "project library enforces native result identity without rejecting empty views",
      "project library refuses contradictory envelopes and wholly invalid lists",
      "project reads follow Rust owners and reject unilateral wire changes",
    ])
    phase = "local-server-reads"
    node("scripts/contracts/generate-local-server-reads.mjs", "--check")
    phase = "inventory"
    const inventory = JSON.parse(run(
      process.execPath,
      ["scripts/contracts/operation-inventory.mjs", "--require-actions", "--native-actions-stdin"],
      JSON.stringify(nativeActions),
    ))
    const gaps = verifyOperationGaps(inventory)
    phase = "boundary"
    const summary = verifyBoundary(inventory, json("check-boundary", "--pilot"))
    summary.writerTests = writerCount
    summary.nativeReaders = readers
    phase = "native-reply-exports"
    summary.replyExports = checkReplyExports(run, full)
    phase = "reply-consumers"
    summary.replyConsumers = verifyWireTests(node("--test", "--test-concurrency=1", "--test-reporter=tap",
      "tests/contracts/native-export-batch.test.mjs",
      "tests/contracts/workspace-page-owner-replies.test.mts",
      "tests/contracts/studio-configuration.test.mts",
      "tests/contracts/desktop-information.test.mts",
      "tests/contracts/desktop-shell-replies.test.mts",
      "tests/contracts/archive-import-wire.test.mjs",
      "tests/contracts/import-receipts.test.mjs",
      "tests/chat/codevalanche-conversation-import-sync-model.test.mts"), 55, [
      "the shell export and terminal mutation report must come from their own tests",
      "display-only import snapshots retain neighbours without confirming the whole list",
      "import lists retain good rows but only the latest complete refresh unlocks actions",
      "only explicit absence is cacheable and conflicting provenance cannot enable sync",
      "only coherent sync receipts may report success, refresh or navigate",
      "endpoints match the per-conversation import contract",
      "a sync reply that cannot be read is no result, and a refusal keeps its own words",
      "archive and import receipts require the original response status including on reads",
      "archive and provenance query encoding preserves cursor bytes and scalar identities",
      "nullable receipts stay distinct from omitted fields and retain isolated UTF-16",
      "catalog restart and body validation preserve distinct error envelopes",
      "archive and import generator follows every writer name and operation",
      "history keeps a legacy entry and installed version when a neighbor is invalid",
      "notices keep raw text and recognize only the historical missing-file answer",
      "notes count Unicode scalars and retain the whole-file fallback",
      "boot GET and POST share the address and reject each other's body",
      "heartbeat keeps an ordinary beat distinct from all five document outcomes",
      "older menu metadata and individually damaged rows still reach row normalization",
      "power claims use UTF-16 length, Rust whitespace and exact work identity",
      "power publication preserves admission errors and separates the older bare acknowledgement",
      "each exported receipt contributes its actual fields to DesktopHost",
      "only complete HTTP receipts accept a successful import body",
      "status and source discovery cannot turn unknown data into empty data",
      "Import refuses a result for a different source in the selected row",
      "import history distinguishes a damaged receipt from a genuine zero count",
      "Rust import responses and their client policy cannot silently diverge",
      "serial native exports stay bound to the exact writer and record count",
      "one native writer requires the singular libtest receipt and an exact export",
      "flags retain old defaults but never infer the effective boolean",
      "Studio reads reject contradictory envelopes and preserve historical partial sidebar replies",
      "draft reads distinguish omitted and cleared revisions and keep readable neighbors",
      "Settings keeps older payloads, damaged HTTP 200 and short POST rejection distinct",
      "page details keep the matching draft and only readable neighbours",
      "foreign page owner, wrong version and unreadable content cannot replace the page",
      "board reads preserve legacy notes and frames without optional metadata",
      "board confirmation checks status and revision before projecting the full row",
      "a failed or foreign thread refresh cannot clear the current page",
      "thread actions require the right page and the requested effect",
    ])
    if (full) summary.replayTests = replayCount
    summary.gaps = gaps
    phase = "owner-cards"
    node("scripts/contracts/generate-owner-cards.mjs", "--check")
    phase = "project-settings-tests"
    summary.projectSettingsNative = projectSettingsNative
    summary.projectSettingsTests = verifyWireTests(node("--test", "--test-concurrency=1", "--test-reporter=tap",
      "tests/contracts/project-settings.test.mjs", "tests/contracts/project-settings-export.test.mjs"), 10, [
        "Project settings project the native state without copying unverified historical fields",
        "Project settings preserve historical states, archived reads and the empty project seed",
        "Project settings reject mismatched identity coercion duplicate members and interrupted replies",
        "Project settings verify six native receipts and reread once after each successful change",
        "Project settings refuse stale unrelated or ambiguous acknowledgements without another write",
        "Project settings apply native scalar list and timing limits before the write",
        "Owner card list and retry consume the native receipt but never a mixed envelope",
        "The shared project transport preserves acknowledged bodies and rejects conflicting or partial success",
        "Project settings project the Rust export independent of whitespace and object order",
        "Project settings project the write vocabulary dimensions and revisions into the client",
      ])
    phase = "project-command-tests"
    summary.projectCommandTests = verifyWireTests(node("--test", "--test-concurrency=1", "--test-reporter=tap",
      "tests/contracts/project-commands.test.mts"), 8, [
        "Project task requests reject invalid identities revisions verbs and lost intent keys before sending",
        "The task client sends each native verb once with its fields and projects only the acknowledgement",
        "A wrong workspace task or coordinator cannot complete a Studio side bar decision",
        "Repeat check and the four owner notices consume distinct native receipts",
        "Project task conflicts keep matching revision details and discard unrelated current rows",
        "Project command consent requires the native target and previous run before posting",
        "Project command acknowledgement binds the entire target and the running id before polling",
        "Native task projection detects drift in request bounds verbs state receipts and refusal details",
      ])
    phase = "owner-card-tests"
    summary.ownerCardTests = verifyWireTests(node("--test", "--test-concurrency=1", "--test-reporter=tap",
      "tests/contracts/owner-cards.test.mts"), 6, [
        "An invalid timestamp cannot hide neighboring owner cards or escape the list reader",
        "An owner card list distinguishes an empty success from refusal and repeated identities",
        "Owner card excerpts follow the native scalar bound including its shortening suffix",
        "A retry closes only the requested owner card after an authentic success or terminal conflict",
        "An unusable owner card identifier never starts a POST",
        "Owner card routes, payloads, enum arms, refusal codes and bounds have native mutation witnesses",
      ])
    phase = "composed-routes"
    summary.routeTests = verifyWireTests(node("--test", "--test-concurrency=1", "--test-reporter=tap",
      "tests/contracts/composed-routes.test.mjs"), 4, [
        "Web Remote moves exactly one companion operation into UI scope without crediting its payload",
        "The catalog query, its continuation and the resnapshot fallback choose the same operation",
        "Changing a catalog method, route, bridge, query or result consumer breaks the UI witness",
        "A dynamic retry and both recovery branches require the real base, parameter and POST call",
      ])
    phase = "desktop-restart"
    summary.restartTests = verifyWireTests(node("--test", "--test-concurrency=1", "--test-reporter=tap",
      "tests/contracts/desktop-host-restart.test.mts"), 5, [
        "Help never credits an ambiguous restart and never repeats a malformed question",
        "Help reads only data properties even on the restart refusal path",
        "the Studio restart adapter carries the optional question and preserves all native answers",
        "all restart outcome names and the refusal follow Rust independently",
        "restart generation blocks request drift and every contradictory native answer shape",
      ])
    phase = "desktop-safe-reset"
    summary.safeResetTests = verifyWireTests(node("--test", "--test-concurrency=1", "--test-reporter=tap",
      "tests/contracts/desktop-safe-reset.test.mts"), 7, [
      "A reset preview accepts the native count and older hosts but no malformed target or hidden member",
      "Only a report for the reviewed plan may complete and native partial or deferred results stay distinct",
      "Reset reports retain all bound refusals and account for each counted directory once",
      "Settings cannot confirm a plan that contains a single malformed row",
      "Settings never displays a wrong-plan success or resends its confirmation",
      "Settings requires fresh confirmation after native mismatch, reports every started deletion and ignores late previews",
      "Safe reset rejects detached routes and every renamed or retyped Serde field",
    ])
    phase = "desktop-subscriptions"
    summary.subscriptionTests = verifyWireTests(node("--test", "--test-concurrency=1", "--test-reporter=tap",
      "tests/contracts/desktop-subscriptions.test.mts"), 10, [
      "the power subscription validates every native variant and both sources of interruptions",
      "only sleep reaches Studio and retained power listeners stop exactly once",
      "power signatures reject a detached host, detector, authority, channel or Studio reader",
      "PTY delivers complete UTF-8 data, the final fragment and exit, then stops after unsubscribe",
      "PTY subscription evidence requires the native sink, final data before exit, projection and Studio routing",
      "Tauri menu delivers native renderer actions to the current handler and rejects late or foreign frames",
      "Tauri load uses the native snapshot guard and never revives a cancelled subscription",
      "Tauri subscription credit requires the native variant, Studio-only emission, payload type and live consumer",
      "each native menu action, sample field, field type, enum member, version and row limit has an independent witness",
      "an unchanged subscription total cannot conceal swapped evidence or a name-only signature",
    ])
    phase = "window-events"
    node("scripts/contracts/generate-window-events.mjs", "--check")
    summary.windowTests = verifyWireTests(node("--test", "--test-concurrency=1", "--test-reporter=tap",
      "tests/contracts/window-events.test.mjs"), 6, [
        "Quick Ask refocuses only on the native payload-free signal and stops after cleanup",
        "The Studio inbox drains the queue at mount and on native wakeups without reading event detail",
        "Window close accepts exactly the ordinary native Event with default flags",
        "All five inbox shapes reject conflicting keys and retain independent Studio policies",
        "Window projections follow Rust constants and reject incompatible enum, serializer or dispatch changes",
        "Window inventory refuses a detached listener, queue reader or stale generated projection",
      ])
    phase = "desktop-host-mutations"
    summary.desktopHost = verifyDesktopMutations(inventory.operations, json("desktop-host-mutations"), verifyCases)
    phase = "vitrina-inventories"
    summary.vitrinaTests = verifyWireTests(node("--test", "--test-concurrency=1", "--test-reporter=tap",
      "tests/contracts/vitrina-inventories.test.mts"), 5, [
      "Vitrina coverage keeps valid files without accepting unknown layouts",
      "Vitrina colors retain usable locations with a retry after a broken row",
      "Vitrina icon catalog accepts the checked fixture and marks an invalid comparison",
      "Vitrina reads only the three local GET inventories and handles cancellation",
      "Vitrina readers track the two inventory owners and the development route limits",
    ])
    phase = "wire-constants"
    node("scripts/contracts/generate-wire-constants.mjs", "--check")
    phase = "plugin-reads"
    summary.pluginTests = verifyWireTests(node("--test", "--test-concurrency=1", "--test-reporter=tap",
      "tests/contracts/plugin-reads.test.mts"), 7, [
      "plugin reference reads preserve older launch plans and exclude ambiguous or blocked names",
      "plugin snapshots keep valid neighbors without confirming a partial operation",
      "plugin receipts require the requested scope, entry, operation and state",
      "plugin imports match their source and an absent receipt never means success",
      "plugin readers follow Rust enum, projection and action changes",
      "plugin picker shows an error beside valid names and never inserts a foreign reference",
      "plugin settings retain confirmed rows on failure and recover with the next complete read",
    ])
    phase = "android-status"
    summary.androidStatusTests = verifyWireTests(node("--test", "--test-concurrency=1", "--test-reporter=tap",
      "tests/contracts/android-status.test.mts"), 5, [
      "Android GET validates native phases, counters and HTTP refusal pairs",
      "Android pane keeps usable image rows read-only and never accepts a plan through GET",
      "An older Android read cannot replace the last valid answer or erase the latest transport failure",
      "Android presence ignores a malformed agent counter and keeps the previous visible state",
      "Android GET follows the actual Rust route, status, image vocabulary and error pairs",
    ])
    phase = "settings-reads"
    node("scripts/contracts/generate-settings-reads.mjs", "--check")
    summary.settingsTests = verifyWireTests(node("--test", "--test-concurrency=1", "--test-reporter=tap",
      "tests/contracts/settings-reads.test.mts", "tests/voice/codevalanche-voice-cancel-during-activation.test.mts"), 15, [
      "voice status and preview reject contradictory envelopes and duplicate installations",
      "voice receipts enforce native size and time while retaining unrelated installations",
      "mixed voice inventories expose only validated installations outside the actionable status",
      "first incomplete voice read shows confirmed installs without accepting offers until a full retry",
      "incomplete voice refresh keeps the last full result read-only and restores offers after recovery",
      "settings screens use the generated readers on both GET and POST",
      "settings Git checks owner source consistency and the exact edit or reset receipt",
      "settings Git follows Rust UTF-16 limits and rejects a different merge method",
      "settings Git card keeps the last good read and blocks edits until recovery",
      "settings voice catalog matches Rust and reads old status without later optional fields",
      "settings voice rejects a partial catalog or a broken job instead of reporting success",
      "settings readers refuse non-2xx, malformed JSON and interrupted bodies",
      "settings generator detects unilateral Rust changes to fields, limits and projections",
      "cancelling a download does not wait for an engine that is still starting",
      "a partial voice receipt keeps the valid catalog visible while the section rechecks",
    ])
    phase = "storage-reads"
    summary.storageTests = verifyWireTests(node("--test", "--test-concurrency=1", "--test-reporter=tap",
      "tests/contracts/storage-reads.test.mts"), 13, [
      "Storage keeps valid rows in native order and marks damaged reports partial",
      "Storage distinguishes low space at the native threshold from contradictory values",
      "Storage cleanup distinguishes disabled state from missing or invalid usage",
      "Storage cleanup receipts never report an estimate or duplicate removed bytes",
      "Storage readers refuse interrupted JSON and transport failure with a success body",
      "Storage contracts follow native categories limits queries and report fields",
    ])
    phase = "reader-contracts"
    node("scripts/contracts/generate-owner-approvals.mjs", "--check")
    summary.readerTests = verifyWireTests(node("--test", "--test-concurrency=2", "--test-reporter=tap",
      "tests/chat/codevalanche-studio-peer-message-presentation.test.mts",
      "tests/chat/codevalanche-studio-prompt-timeline-model.test.mts",
      "tests/contracts/unread-badge.test.mjs",
      "tests/contracts/owner-approvals-screen.test.mjs",
      "tests/contracts/owner-approvals-wire.test.mjs"), 43, [
      "historical outcomes never show their JSON, and only finished ones are counted as finished",
      "the timeline preserves ambiguous ledger text instead of asserting a successful merge or delivery",
      "a Rust unread row cannot silently change its identity, link or count",
      "owner approvals read the exact project once and carry validated rows into cards",
      "every owner approvals declaration mutation breaks both the Rust reference copy and the generated client",
    ])
    phase = "usage-limits"
    node("scripts/contracts/generate-usage-limits.mjs", "--check")
    node("--test", "--test-reporter=tap", "tests/contracts/usage-limits.test.mts")
    phase = "wire-consumers"
    const wireLog = node("--test", "--test-concurrency=1", "--test-reporter=tap",
      "tests/contracts/wire-links.test.mjs",
      "tests/contracts/recovery-client.test.mjs", "tests/contracts/queued-steer-client.test.mjs",
      "tests/contracts/prompt-queue-client.test.mjs",
      "tests/contracts/protocol-reads-client.test.mjs",
      "tests/contracts/run-events-client.test.mjs",
      "tests/contracts/conversation-report.test.mjs",
      "tests/contracts/run-steps-client.test.mjs",
      "tests/contracts/run-direct-client.test.mjs",
      "tests/contracts/run-attachments-client.test.mjs",
      "tests/contracts/run-passive-client.test.mjs",
      "tests/contracts/run-steer-client.test.mjs",
      "tests/contracts/run-commands-client.test.mjs",
      "tests/codevalanche-composer-steer-follow-up-chain.test.mts",
      "tests/contracts/run-streams-client.test.mjs",
      "tests/chat/queue-reply-failures.test.mts", "tests/n10/r10-steer-stale-reservation.test.mts", "tests/contracts/codevalanche-run-recovery-state-route.test.mts",
      "tests/automations/automation-ownership-many-projects.test.mts", "tests/automations/automation-form-limits.test.mts",
      "tests/localization/codevalanche-studio-snapshot-restore-authority.test.mts",
      "tests/agents/projects-merge-answer-limit.test.mts", "tests/contracts/desktop-host-contract.test.mts",
      "tests/contracts/workspace-ignored-folder.test.mts", "tests/contracts/workspace-preview-reply.test.mts",
      "tests/contracts/workspace-text-limits.test.mts", "tests/shared/new-file-title-limit.test.mts",
      "tests/shared/codevalanche-page-comment-emoji.test.mts", "tests/shared/codevalanche-page-comment-turn.test.mts",
      "tests/git/pull-request-form-limits.test.mts", "tests/shared/codevalanche-cut-emoji-requests.test.mts",
      "tests/automations/automation-zone-rules.test.mts", "tests/chat/codevalanche-diff-quoted-file-names.test.mts", "tests/chat/codevalanche-jfif-attachment-name.test.mts", "tests/chat/codevalanche-relative-file-link-names.test.mts", "tests/limits/codevalanche-usage-limit-codes-match-engine.test.mts", "tests/settings/codevalanche-project-folders-letter-case.test.mts", "tests/contracts/wire-rules.test.mjs",
      "tests/contracts/agent-text-limits.test.mts",
      "tests/contracts/git-status.test.mjs",
      "tests/contracts/archive-replies.test.mts",
      "tests/contracts/archive-project-reads.test.mts",
      "tests/contracts/local-server-reads.test.mts",
      "tests/contracts/folder-listing-read.test.mts",
      "tests/contracts/git-picker.test.mjs",
      "tests/contracts/workspace-inspection.test.mts",
      "tests/contracts/file-snapshot-replies.test.mts",
      "tests/contracts/workspace-result-versions.test.mts",
      "tests/contracts/workspace-close.test.mjs",
      "tests/contracts/desktop-host-mutations.test.mjs",
      "tests/contracts/workspace-search-read.test.mts",
      "tests/contracts/git-activity.test.mjs",
      "tests/contracts/terminal-shells-read.test.mts",
      "tests/contracts/run-steps-store.test.mjs",
      "tests/contracts/workspace-artifacts-read.test.mts",
      "tests/contracts/git-sidebar-read.test.mts",
      "tests/contracts/git-preferences.test.mjs",
      "tests/git/search-replace-preview-outdated.test.mts", "tests/git/search-replace-undo-review.test.mts",
      "tests/contracts/sidebar-conversations-read.test.mts",
      "tests/contracts/activity-snapshot-read.test.mts",
      "tests/contracts/chat-replies.test.mjs",
      "tests/contracts/git-actions.test.mts",
      "tests/contracts/activity-inbox-replies.test.mjs",
      "tests/contracts/git-branch-pr.test.mts",
      "tests/contracts/durable-replies.test.mts",
      "tests/contracts/activity-replies-generator.test.mjs",
      "tests/contracts/automation-reads.test.mts",
      "tests/contracts/project-views.test.mjs",
      "tests/contracts/diagnostic-preview.test.mts",
      "tests/contracts/run-diff-inspection.test.mts",
      "tests/settings/codevalanche-feedback-submit.test.mts",
      "tests/contracts/neural-replies.test.mts",
      "tests/contracts/project-view-types.test.mts",
      "tests/contracts/automation-writes.test.mts",
      "tests/contracts/pr-drafts.test.mts",
      "tests/contracts/transcription-replies.test.mts",
      "tests/contracts/onboarding-projects.test.mts",
      "tests/contracts/project-views4.test.mjs",
      "tests/contracts/workspace-file-actions.test.mts",
      "tests/contracts/transfer-replies.test.mts",
      "tests/contracts/desktop-attachment-pick.test.mts",
      "tests/contracts/editor-file-replies.test.mjs",
      "tests/contracts/agent-actions-gate.test.mjs",
      "tests/contracts/overview-owner-questions.test.mts",
      "tests/contracts/page-edit-replies.test.mjs",
      "tests/contracts/run-permission-client.test.mjs",
      "tests/contracts/workspace-resource-replies.test.mjs",
      "tests/contracts/studio-file-reports.test.mjs",
      "tests/contracts/workspace-panel-attachments.test.mjs",
      "tests/contracts/desktop-power-settings.test.mts",
      "tests/contracts/start-receipts.test.mjs",
      "tests/contracts/action-dispatch-links.test.mjs",
      "tests/contracts/action-screen-links.test.mjs",
      "tests/contracts/studio-response-aliases.test.mts",
      "tests/contracts/run-start-declaration.test.mjs",
      "tests/contracts/typed-http-owners.test.mjs",
      "tests/contracts/native-writer-gate.test.mjs",
      "tests/contracts/native-reader-gate.test.mjs",
      "tests/contracts/native-replies.test.mjs",
      "tests/contracts/agent-actions-render.test.mjs",
      "tests/contracts/action-owner-evidence.test.mjs",
      "tests/contracts/stop-request-projection.test.mjs",
      "tests/contracts/voice-status-and-activity.test.mjs",
      "tests/contracts/dictation-http-replies.test.mjs",
      "tests/contracts/journal-replies.test.mjs",
      "tests/contracts/message-reactions.test.mjs",
      "tests/contracts/conversation-http-clients.test.mjs",
      "tests/contracts/project-action-status.test.mjs",
      "tests/contracts/conversation-slice-read.test.mjs",
      "tests/contracts/partial-review-notice.test.mjs",
      "tests/chat/codevalanche-ai-review-confirmations.test.mts",
      "tests/contracts/harness-catalog-reply.test.mjs",
      "tests/contracts/review-ledger.test.mjs",
      "tests/contracts/prompt-queue-owners.test.mjs",
      "tests/contracts/run-events-screen.test.mjs",
      "tests/contracts/run-start-screen.test.mjs", "tests/contracts/run-input-chain.test.mjs",
      "tests/contracts/prompt-queue-screen.test.mjs",
      "tests/contracts/agent-sse-readers.test.mts",
      "tests/contracts/run-read-screen-chain.test.mjs",
      "tests/contracts/run-execute-resume-screen.test.mjs",
      "tests/contracts/live-stream-client.test.mjs", "tests/components/codevalanche-running-work-visibility-stream.test.mts", "tests/contracts/run-event-detail-owner.test.mjs", "tests/contracts/run-event-detail-screen.test.mjs",
      "tests/contracts/recovery-screen-chain.test.mjs",
      "tests/contracts/workspace-attachment-flow.test.mjs",
      "tests/contracts/context-occupancy.test.mjs",
      "tests/contracts/context-occupancy-percent.test.mjs",
      "tests/contracts/session-recovery-screen.test.mjs", "tests/agents/codevalanche-recovery-continue-shown-run.test.mts",
      "tests/contracts/message-consumers.test.mjs")
    summary.wireTests = verifyWireTests(wireLog, 1377)
    const read = file => readFileSync(resolve(root, file), "utf8").replaceAll("\r", "")
    const operations = messageOperations(read).operations
    summary.messageMutations = verifyMessageMutations(wireLog, operations)
    summary.messageConsumers = linkMessageConsumers(inventory, operations, read)
    phase = "regressions"
    summary.regressions = verifyCases(json("agent-action-regressions"), regressions.map(item => item.id),
      new Map(regressions.map(item => [item.id, item.expected])))
    phase = "legacy-actions"
    summary.compatibility = verifyCompatibilityTests(node("--test", "--test-concurrency=1", "--test-reporter=tap",
      "tests/contracts/agent-actions-1190-decisions.test.mts",
      "tests/contracts/agent-actions-1190-history.test.mts",
      "tests/contracts/agent-actions-1190-journal.test.mts",
      "tests/contracts/agent-actions-1190-lists.test.mts",
      "tests/contracts/agent-actions-1190-pending.test.mts",
      "tests/contracts/agent-actions-1190-wire.test.mts",
      "tests/contracts/agent-actions-pending-scope.test.mts",
      "tests/contracts/agent-actions-protocol.test.mts"))
    phase = "consumers"
    summary.consumers = verifyConsumerTests(node("--test", "--test-concurrency=1", "--test-reporter=tap",
      "tests/contracts/agent-action-consumption.test.mjs",
      "tests/contracts/agent-actions-question-integration.test.mjs"), consumerCases)
    if (full) {
      phase = "mutations"
      const names = actions.flatMap(id => planMutations(id, wire.operations[id]).map(item => item.id))
      summary.detected = verifyCases(json("agent-action-mutations"), names,
        new Map(names.map(name => [name, "drift:" + name])))
      phase = "parity"
      summary.compared = verifyParity(node("--test", "--test-reporter=tap",
        "tests/contracts/agent-action-parity.test.mjs"), parityFamilies)
      phase = "workspace-search-parity"
      summary.searchComparatorTests = verifyWireTests(node("--test", "--test-reporter=tap",
        "tests/contracts/workspace-search-parity.test.mjs"), 2, [
        "Workspace search checks original UTF-8 bytes and UTF-16 offsets with the live Studio reader",
        "Workspace search refuses missing or repeated native rows, an unconfirmed run and byte drift",
      ])
      summary.searchParity = verifyLiteralMatches(run("cargo", ["test", "--offline", "--locked",
        "--manifest-path", "desktop/native/rust/Cargo.toml", "-p", "codevalanche-projects", "--lib",
        "--", "--exact", "--nocapture", "--test-threads=1", "--color", "never", "--format", "pretty", literalTest]))
    }
    console.log(JSON.stringify({ ok: true, full, ...summary, elapsedMs: Math.round(performance.now() - start) }))
  } catch (error) {
    const reason = String(error.message).split(/\r?\n/u)[0].slice(0, 240)
    console.error("OPRIT agent-actions " + phase + " " + reason)
    process.exitCode = 1
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) main(process.argv.slice(2))
