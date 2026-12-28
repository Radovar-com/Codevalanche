import test from "node:test"
import assert from "node:assert/strict"
import { renderSearchFold, verifyBoundary, verifyCases, verifyConsumerTests, verifyNative, verifyParity } from "../../scripts/contracts/check-agent-actions.mjs"
import { nativeOutput } from "./agent-action-native-output.mjs"

test("only a confirmed, ordered native fold can update the search contract", () => {
  const log = (pairs) => [
    "running 1 test", "test fold::tests::export_studio_search_fold ...",
    "CV_STUDIO_SEARCH_FOLD " + JSON.stringify(pairs), "ok",
    "test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 1 filtered out",
  ].join("\n")
  const valid = log([[65, 97], [66, 98]])
  assert.match(renderSearchFold(valid.replaceAll("\n", "\r\n")), /"AaBb"/u)
  for (const invalid of [valid + "\n" + valid, valid.replace("1 passed", "0 passed"), valid.replace("...","???"),
    log([]), log([[65, 65]]), log([[65, 97], [65, 98]]), log([[66, 98], [65, 97]]), log([[65, 0xd800]]),
    log([[0x10000, 97]]), log([[65, 97, 98]]), log([[65, 2.5]])]) {
    assert.throws(() => renderSearchFold(invalid))
  }
})

const keys = ["runs.approve", "runs.question", "runs.cancel"]
const operations = Object.fromEntries(keys.map(key => {
  const owner = key.split(".")[1]
  return [key, {
    method: "POST",
    path: "/api/codevalanche-desktop/agent/runs/{runId}/" + owner,
    action: "agent.run",
    request: { fields: [key] },
  }]
}))
const source = JSON.stringify({ operations })

test("the native export needs eleven named tests and a matching declaration", () => {
  const valid = nativeOutput({ operations })
  const [header, owner, marker, ok, approve, cancel, question, ...other] = valid.trimEnd().split("\n")
  const passed = other.pop()
  assert.equal(other.length, 7)
  assert.deepEqual(verifyNative(valid, source), { operations })
  assert.deepEqual(verifyNative(valid.replace("...\n", "... \n").replaceAll("\n", "\r\n"), source), { operations })
  for (const wrong of [
    marker, passed, valid.replace(marker, ""), valid.replace(passed, ""),
    valid.replace(marker, marker + "\n" + marker), valid + passed,
    valid.replace("11 passed", "0 passed"), valid.replace("0 ignored", "1 ignored"),
    valid.replace("0 failed", "1 failed"), valid.replace("0 measured", "1 measured"),
    valid.replace("runs.cancel", "runs.delete"), valid.replace("fields", "names"),
    valid.replace(header, "running 5 tests"), valid.replace(owner, owner + "_other"),
    valid.replace("\n" + ok + "\n", "\nFAILED\n"), valid.replace(approve, cancel),
    valid.replace(cancel, approve), valid.replace(question, question.replace(" ... ok", " ... ignored")),
    valid.replace(approve, approve.replace("::tests::", "::other::")),
    ...[approve, cancel, question, ...other].map(row => valid.replace(row, "")),
    [header, approve.slice(0, -3), marker, ok, owner + " ok", cancel, question, ...other, passed].join("\n"),
  ]) {
    assert.throws(() => verifyNative(wrong, source))
  }
})

test("the native export includes all additional message declarations, including policy", () => {
  const valid = nativeOutput({ operations })
  const raw = JSON.parse(valid.split("\n")[2].slice("CV_AGENT_ACTIONS_WIRE ".length))
  assert.equal(Object.keys(raw.messages ?? {}).length, 24)
  assert.deepEqual(verifyNative(valid, source), { operations })
  const check = next => assert.throws(() => verifyNative(nativeOutput({ operations, messages: next }), source), /native message/u)
  check(undefined)
  check({ ...raw.messages, extra: raw.messages["runs.input"] })
  for (const id of Object.keys(raw.messages)) {
    const changed = structuredClone(raw.messages)
    delete changed[id].policy
    check(changed)
    delete changed[id]
    check(changed)
  }
})

test("the native export requires compiled action owner evidence for all three routes", () => {
  const valid = nativeOutput({ operations })
  const raw = JSON.parse(valid.split("\n")[2].slice("CV_AGENT_ACTIONS_WIRE ".length))
  assert.equal(raw.actionOwners.length, 3)
  assert.deepEqual(verifyNative(nativeOutput({ operations, actionOwners: [...raw.actionOwners].reverse() }), source), { operations })
  for (const badOwners of [
    undefined,
    raw.actionOwners.slice(0, 2),
    [raw.actionOwners[0], raw.actionOwners[0], raw.actionOwners[2]],
    [...raw.actionOwners, raw.actionOwners[0]],
    raw.actionOwners.map(entry => entry.id === "runs.cancel" ? { ...entry, tag: "APPROVE" } : entry),
    raw.actionOwners.map(entry => entry.id === "runs.cancel" ? { ...entry, owner: "other" } : entry),
    raw.actionOwners.map(entry => entry.id === "runs.cancel" ? { ...entry, method: "GET" } : entry),
    raw.actionOwners.map(entry => entry.id === "runs.cancel" ? { ...entry, native: "/api/other" } : entry),
    raw.actionOwners.map(entry => {
      if (entry.id !== "runs.question") return entry
      const copy = { ...entry }
      delete copy.owner
      return copy
    }),
  ]) {
    assert.throws(() => verifyNative(nativeOutput({ operations, actionOwners: badOwners }), source))
  }
})

test("empty, ambiguous and partial operation links fail the boundary check", () => {
  const inventory = { ok: true, check: "operation-inventory", operations: keys,
    summary: { linkedActions: keys, globalCandidates: 3, pilotDistinct: 3 } }
  const boundary = { ok: true, scope: "pilot", sourceFiles: 24, compilerIssues: [],
    pilot: { operations, problems: [] }, global: { jsonAssumptions: { sites: 1 }, aliasedJsonAssertions: { sites: 1 }, directJsonAssertions: { sites: 1 }, typedJsonReads: { sites: 1 }, assignedJsonReads: { sites: 1 } } }
  assert.equal(verifyBoundary(inventory, boundary).globalAssumptions, 1)
  assert.equal(verifyBoundary(inventory, boundary).assignedJsonReads, 1)
  assert.equal(verifyBoundary(inventory, boundary).aliasedJsonAssertions, 1)
  for (const [key, limit] of [["aliasedJsonAssertions", 8], ["jsonAssumptions", 159]]) {
    const report = sites => ({ ...boundary, global: { ...boundary.global, [key]: { sites } } })
    for (const sites of [0, limit]) assert.doesNotThrow(() => verifyBoundary(inventory, report(sites)))
    for (const sites of [undefined, -1, 0.1, limit + 1]) {
      assert.throws(() => verifyBoundary(inventory, report(sites)), /above budget/u)
    }
  }
  for (const sites of [undefined, -1, 0.1, 4]) {
    const global = { ...boundary.global, assignedJsonReads: { sites } }
    assert.throws(() => verifyBoundary(inventory, { ...boundary, global }), /assigned JSON read count/u)
  }
  for (const sites of [undefined, -1, 0.1, 2]) {
    const global = { ...boundary.global, typedJsonReads: { sites } }
    assert.throws(() => verifyBoundary(inventory, { ...boundary, global }))
  }
  for (const sites of [undefined, -1, 0.1, 59]) {
    const global = { ...boundary.global, directJsonAssertions: { sites } }
    assert.throws(() => verifyBoundary(inventory, { ...boundary, global }))
  }
  for (const change of [{ ok: false }, { sourceFiles: 0 }, { compilerIssues: [42] },
    { pilot: { operations, problems: ["raw"] } }, { pilot: { operations: {}, problems: [] } }]) {
    assert.throws(() => verifyBoundary(inventory, { ...boundary, ...change }))
  }
  for (const linkedActions of [[], keys.slice(0, 2), [keys[0], keys[0], keys[2]]]) {
    assert.throws(() => verifyBoundary({ ...inventory, summary: { ...inventory.summary, linkedActions } }, boundary))
  }
})

test("a successful process cannot substitute for the expected mutation or its exact reason", () => {
  const ids = ["first", "second"]
  const reasons = new Map(ids.map(id => [id, "drift:" + id]))
  const cases = ids.map(id => ({ id, expected: reasons.get(id), actual: reasons.get(id), detected: true }))
  const report = { ok: true, total: 2, detected: 2, missed: 0, invalid: 0, cases }
  assert.equal(verifyCases(report, ids, reasons), 2)
  for (const change of [{ invalid: 1 }, { missed: 1 }, { total: 1 }, { detected: 1 },
    { cases: [cases[0], cases[0]] }, { cases: [cases[0], { ...cases[1], detected: false }] },
    { cases: [cases[0], { ...cases[1], expected: "compile", actual: "compile" }] }]) {
    assert.throws(() => verifyCases({ ...report, ...change }, ids, reasons))
  }
  assert.throws(() => verifyCases(report, [], reasons))
})

test("parity requires real comparisons of fixed and generated inputs and no skipped tests", () => {
  const record = { ok: true, total: 3, compared: 3, fixed: 1, generated: 2, mismatches: [],
    families: { names: { fixed: 1, generated: 2 } } }
  const end = "# pass 2\n# fail 0\n# skipped 0\n# cancelled 0\n# todo 0\n"
  const line = raw => "# CV_AGENT_ACTION_PARITY " + JSON.stringify(raw) + "\n"
  assert.equal(verifyParity(line(record) + end), 3)
  for (const change of [{ ok: false }, { mismatches: [1] }, { families: {} }, { compared: 2 },
    { families: { names: { fixed: 0, generated: 3 } } }]) {
    assert.throws(() => verifyParity(line({ ...record, ...change }) + end))
  }
  assert.throws(() => verifyParity(line(record) + end.replace("skipped 0", "skipped 1")))
  assert.throws(() => verifyParity(line(record) + line(record) + end))
})

test("an export without its three native policy witnesses is not a successful gate", () => {
  const lone = [
    "running 1 test",
    "test http::runs::action_routes::tests::export_agent_action_contracts ...",
    "CV_AGENT_ACTIONS_WIRE " + source,
    "ok",
    "test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 847 filtered out; finished in 0.01s",
  ].join("\n")
  assert.throws(() => verifyNative(lone, source), /native test inventory/u)
})

test("consumer checks require each case exactly once and a complete successful TAP run", () => {
  const cases = ["decision", "form"]
  const tap = ["TAP version 13", "ok 1 - decision", "ok 2 - form", "1..2", "# tests 2", "# suites 0",
    "# pass 2", "# fail 0", "# cancelled 0", "# skipped 0", "# todo 0"].join("\n")
  assert.equal(verifyConsumerTests(tap, cases), 2)
  assert.equal(verifyConsumerTests(tap.replaceAll("\n", "\r\n"), cases), 2)
  for (const change of [tap.replace("form", "decision"), tap.replace("decision", "other"),
    tap.replace("ok 2", "not ok 2"), tap.replace("ok 2", "ok 1"), tap.replace("1..2", "1..1"),
    tap.replace("skipped 0", "skipped 1"), tap.replace("todo 0", "todo 1"), tap.replace("# tests 2", ""),
    tap + "\n# pass 2", tap + "\nBail out!"]) {
    assert.throws(() => verifyConsumerTests(change, cases))
  }
})

test("A missing, replaced or moved legacy Stop subcase cannot count as a compatibility pass", async () => {
  const { readFileSync } = await import("node:fs")
  const { verifyCompatibilityTests } = await import("../../scripts/contracts/check-agent-actions.mjs")
  const names = JSON.parse(readFileSync(new URL("./agent-actions-compatibility.json", import.meta.url), "utf8"))
  const summary = ["# tests 111", "# suites 0", "# pass 111", "# fail 0", "# cancelled 0", "# skipped 0", "# todo 0"]
  const tap = [...names, ...summary].join("\n")
  assert.equal(verifyCompatibilityTests(tap), 111)
  const item = "    ok 1 - terminal cannot be confirmed on HTTP 400"
  for (const bad of [tap.replace(item, ""), tap.replace(item, item + "\n" + item),
    tap.replace(item, item.replace("400", "500")), tap.replace(item, item.trimStart()),
    tap.replace("1..24", "1..23"), tap.replace("1..83", "1..84"), tap.replace("# tests 111", "# tests 110"),
    tap.replace("# skipped 0", "# skipped 1"), tap + "\nBail out!"]) {
    assert.throws(() => verifyCompatibilityTests(bad))
  }
})

test("parity checks reject the loss of a family or its independent comparison", () => {
  const names = ["approve", "question"]
  const record = { ok: true, total: 4, compared: 4, fixed: 2, generated: 2, independent: 1, mismatches: [],
    families: { approve: { fixed: 1, generated: 1 }, question: { fixed: 1, generated: 1 } } }
  const result = raw => "# CV_AGENT_ACTION_PARITY " + JSON.stringify(raw) +
    "\n# pass 2\n# fail 0\n# skipped 0\n# cancelled 0\n# todo 0\n"
  assert.equal(verifyParity(result(record), names), 4)
  assert.throws(() => verifyParity(result({ ...record, independent: 0 }), names))
  assert.throws(() => verifyParity(result({ ...record, families: { approve: { fixed: 2, generated: 2 } } }), names))
})

test("wire probes must run to completion without skipped cases", async () => {
  const { verifyWireTests } = await import("../../scripts/contracts/check-agent-actions.mjs")
  const log = "ok 1 - first\nok 2 - second\n1..2\n# tests 2\n# suites 0\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n"
  const cases = ["first", "second"]
  assert.equal(verifyWireTests(log, 2, cases), 2)
  assert.throws(() => verifyWireTests(log, 2), /required wire case/)
  assert.throws(() => verifyWireTests(log.replace("second", "other"), 2, cases), /required wire case/)
  assert.throws(() => verifyWireTests(log, 2, ["first", "first"]))
  assert.throws(() => verifyWireTests(log, 3, cases))
  for (const bad of [log.replace("ok 2", "not ok 2"), log.replace("skipped 0", "skipped 1"),
    log.replace("second", "first"), log.replace("1..2", "1..0"), log.replace("pass 2", "pass 0")]) {
    assert.throws(() => verifyWireTests(bad, 2, cases))
  }
})

test("operation inventory rejects growing native and screen gaps without penalising typed commands", async () => {
  const { verifyOperationGaps } = await import("../../scripts/contracts/check-agent-actions.mjs")
  const { main } = await import("../../scripts/contracts/operation-inventory.mjs")
  const inventory = main(["--require-actions"])
  const gaps = verifyOperationGaps(inventory)
  const typed = { transport: "tauri", signature: { request: "void", response: "string" } }
  function add(row, key = "operations") {
    return { ...inventory, [key]: [...inventory[key], row] }
  }
  assert.deepEqual(verifyOperationGaps(add(typed)), gaps)
  for (const row of [{ transport: "tauri" }, { transport: "http" }, { transport: "subscription" },
    { transport: "window-event" }]) assert.throws(() => verifyOperationGaps(add(row)), /exceeds/u)
  for (const signature of [{ request: "unknown" }, { response: "unknown" }, { opaqueRequestEnvelope: true }]) {
    assert.throws(() => verifyOperationGaps(add({ ...typed, signature })), /exceeds/u)
  }
  assert.throws(() => verifyOperationGaps(add({ transport: "http" }, "outside")), /exceeds/u)
  assert.throws(() => verifyOperationGaps({ ...inventory, summary: { ...inventory.summary, unknownResponse: 0 } }), /inconsistent/u)
})

test("direct JSON assertions include catch and await chains without counting validated unknowns", async () => {
  const { directJsonCast } = await import("../../scripts/contracts/check-boundary.mjs")
  const { ts } = await import("../../scripts/contracts/boundary-program.mjs")
  for (const [source, expected] of [
    ["await reply.json() as Body", 1],
    ["(await reply['json']().catch(() => null)) as Body | null", 1],
    ["(await reply.json().finally(clean)) as unknown as Body", 1],
    ["(await reply.json()) as unknown", 0],
    ["parse(await reply.json()) as Body", 0],
    ["Response.json({}) as Response", 0],
  ]) {
    const file = ts.createSourceFile("fixture.ts", source, ts.ScriptTarget.Latest, true)
    let count = 0
    function visit(node) {
      if (directJsonCast(node)) count++
      ts.forEachChild(node, visit)
    }
    visit(file)
    assert.equal(count, expected, source)
  }
})

test("simple JSON aliases keep the original read and the unverified cast distinct", async () => {
  const { inspectBoundaryFixture } = await import("../../scripts/contracts/check-boundary.mjs")
  const source = [
    "type Wire = { ok: boolean }",
    "declare function isWire(value: unknown): value is Wire",
    "declare function parse(value: unknown): Wire",
    "export async function inspect(reply: Response) {",
    "  const pending = (reply['json']())",
    "  const raw: unknown = await (pending).catch(() => null).finally(() => {})",
    "  const copy = ((raw as unknown)!)",
    "  const first = (copy) as Wire",
    "  const second = <Wire>((raw))",
    "  const third = (await reply.json()) as Wire",
    "  const safe = parse(raw) as Wire",
    "  const unknown = raw as unknown",
    "  const shadow = (raw: Wire) => raw as Wire",
    "  let changed = await reply.json()",
    "  changed = parse(changed)",
    "  const checked = changed as Wire",
    "  const response = Response.json({ok:true})",
    "  const made = response as Response",
    "  let late: unknown",
    "  late = await reply.json()",
    "  const delayed = late as Wire",
    "  const method = 'text'",
    "  const json = method",
    "  const text = await reply[json]()",
    "  const other = text as Wire",
    "  const decoded = (await reply.json().then(parse))",
    "  const good = decoded as Wire",
    "  const clean = parse(raw)",
    "  const alsoGood = clean as Wire",
    "  const alias = await reply.json()",
    "  const check = (alias satisfies Wire)",
    "  type Unchecked = unknown",
    "  const opaque = raw as Unchecked",
    "  if (!isWire(raw)) return",
    "  return raw as Wire",
    "}",
  ].join("\n")
  const report = inspectBoundaryFixture({ "app/read.ts": source })
  assert.deepEqual(report.compilerIssues, [])
  assert.deepEqual(report.directJsonAssertions.map(row => row.line), [10])
  assert.deepEqual(report.aliasedJsonAssertions?.map(row => [row.line, row.read.line]) ?? [], [[8, 5], [9, 5], [21, 20], [31, 30]])
  assert.deepEqual(report.global.aliasedJsonAssertions, { sites: 4, files: 1 })
  assert.ok(report.global.problems.some(row => row.reason === "json-alias-assertion" && row.count === 4))
})

test("typed JSON declarations, satisfies expressions and return positions cannot bypass the cast inventory", async () => {
  const { inspectBoundaryFixture } = await import("../../scripts/contracts/check-boundary.mjs")
  const source = [
    "type Wire = { ok: boolean }",
    "declare function parse(value: unknown): Wire",
    "export async function inspect(reply: Response): Promise<Wire> {",
    "  const payload: Wire = await reply.json()",
    "  const other: Wire = await reply['json']().catch(() => null).finally(() => {})",
    "  const check = (await reply.json()) satisfies Wire",
    "  const direct = (await reply.json()) as Wire",
    "  const raw: unknown = await reply.json()",
    "  const checked: Wire = parse(await reply.json())",
    "  const response: Response = Response.json({ok:true})",
    "  return await reply.json()",
    "}",
    "const passthrough = (reply: Response): Promise<unknown> => reply.json()",
    "const unsafe = async (reply: Response): Promise<Wire> => (await reply.json())",
    "const checked = async (reply: Response): Promise<Wire> => parse(await reply.json())",
  ].join("\n")
  const report = inspectBoundaryFixture({ "app/read.ts": source })
  assert.deepEqual(report.compilerIssues, [])
  assert.deepEqual(report.directJsonAssertions.map(row => row.line), [7])
  assert.deepEqual(report.typedJsonReads.map(row => row.line), [4, 5, 6, 11, 14])
  assert.deepEqual(report.global.typedJsonReads, { sites: 5, files: 1 })
  assert.ok(report.global.problems.some(row => row.reason === "json-typed-read" && row.count === 5))
})

test("A separate typed assignment cannot hide a raw read behind await, catch or a fallback", async () => {
  const { inspectBoundaryFixture } = await import("../../scripts/contracts/check-boundary.mjs")
  const source = [
    "type Wire = { ok: boolean }",
    "declare function parse(value: unknown): Wire",
    "export async function inspect(reply: Response, target: {data: Wire}, choose: boolean) {",
    "  let payload: Wire | null",
    "  let raw: unknown",
    "  let pending: Promise<unknown>",
    "  payload = await reply.json()",
    "  target.data = (await reply['json']().catch(() => null).finally(() => {}))!",
    "  payload = choose ? await reply.json() : null",
    "  payload = (await reply.json()) ?? null",
    "  raw = await reply.json()",
    "  pending = reply.json()",
    "  payload = parse(await reply.json())",
    "  payload = await reply.json() as Wire",
    "  payload = (await reply.json()) satisfies Wire",
    "}",
  ].join("\n")
  const report = inspectBoundaryFixture({ "app/assigned.ts": source })
  assert.deepEqual(report.compilerIssues, [])
  assert.deepEqual(report.assignedJsonReads?.map(row => row.line), [7, 8, 9, 10])
  assert.deepEqual(report.directJsonAssertions.map(row => row.line), [14])
  assert.deepEqual(report.typedJsonReads.map(row => row.line), [15])
  assert.deepEqual(report.global.assignedJsonReads, { sites: 4, files: 1 })
  assert.ok(report.global.problems.some(row => row.reason === "json-assigned-read" && row.count === 4))
})

test("message mutations require exactly one result per planned edit on every operation", async () => {
  const { verifyMessageMutations } = await import("../../scripts/contracts/check-agent-actions.mjs")
  const declarations = { read: { method: "GET", limit: 1 }, send: { method: "POST" } }
  const first = { operation: "read", total: 2, refused: ["read:value/method"], changed: ["read:value/limit"] }
  const second = { operation: "send", total: 1, refused: [], changed: ["send:value/method"] }
  const tap = (...rows) => rows.map(row => "# " + JSON.stringify(row)).join("\r\n")
  assert.equal(verifyMessageMutations(tap(second, first), declarations), 3)
  const good = tap(first, second)
  const repeated = tap(second).replace('{"operation":', '{"operation":"other","operation":')
  for (const bad of [good + "\n" + tap({ total: 1, ...second }), good + "\n" + tap(second).replace("# ", "#  "),
    tap(first) + "\n" + repeated, good + "\n" + tap({ ...second, operation: "foreign" }).replace("# ", "  # "),
    tap(first), tap(first, second, first), tap(first, second, { ...second, operation: "other" }),
    tap(first, { ...second, changed: first.changed }), tap(first, { ...second, total: 2 }),
    tap({ ...first, refused: first.changed }, second), tap({ ...first, refused: null }, second),
    tap({ ...first, refused: [], total: 1 }, second), tap(first, second) + '\n# {"operation":']) {
    assert.throws(() => verifyMessageMutations(bad, declarations))
  }
  assert.throws(() => verifyMessageMutations("", {}))
})

test("window and subscription reports must retain their exact producer, listener, channel and payload", async t => {
  const { verifyOperationGaps } = await import("../../scripts/contracts/check-agent-actions.mjs")
  const { main } = await import("../../scripts/contracts/operation-inventory.mjs")
  const inventory = main(["--require-actions"])
  verifyOperationGaps(inventory)
  const channel = (row, value) => {
    row.id = "event:" + value
    row.signature.channel = value
    row.witnesses[0].marker = value
  }
  for (const [label, change] of Object.entries({
    repeated: row => { row.signature.payload.variants[1] = row.signature.payload.variants[0] },
    foreign: row => { row.signature.payload.variants[1].tag = "other" },
    unit: row => { row.signature.payload.quickAskScalars = "1" },
    listener: (row, close) => { [row.witnesses, close.witnesses] = [close.witnesses, row.witnesses] },
    signal: row => { row.signature.name = "foreign"; row.id = "dom:foreign" },
    channel: (_, __, menu) => channel(menu, "codevalanche-desktop:foreign"),
    swapped: (_, __, menu, load) => {
      const first = menu.signature.channel
      channel(menu, load.signature.channel)
      channel(load, first)
    },
  })) {
    const next = structuredClone(inventory)
    const find = match => next.operations.find(match)
    change(find(r => r.signature?.listener === "onDesktopInbox"), find(r => r.signature?.listener === "onDesktopCloseRequest"),
      find(r => r.methodName === "onMenuAction"), find(r => r.methodName === "hostLoad.onSnapshot"))
    assert.throws(() => verifyOperationGaps(next), /event evidence/u, label)
    t.diagnostic("refused signal edit " + label)
  }
})
