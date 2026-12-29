import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import test from "node:test"
import { runInNewContext } from "node:vm"
import { readCodevalancheConversationMarkdown as markdown } from "../../app/studio/_components/codevalancheConversationMarkdownExport.ts"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const target = { workspaceId: "w", conversationId: "c" }
const entry = { id: "m", kind: "user", body: "First", createdAt: "now" }
const report = { workspaceId: "w", entries: [entry], entryTotal: 1, entryLimit: null, entriesTruncated: false }
const body = { ok: true, report }
const words = { you: "User", agent: "Agent", steps: "Steps", stepsFailed: "Unavailable", changedFiles: "Files" }
function exportFile(value, asked = []) {
  return markdown({ ...target, title: "Test", words, fetchImpl: async path => {
    asked.push(path)
    return Response.json(value)
  } })
}

test("Markdown never exports a contradictory count, truncation flag or failed response", async () => {
  for (const change of [{ entryTotal: 2 }, { entryTotal: 0 }, { entryTotal: 1.1 }, { entryLimit: -1 },
    { entriesTruncated: "false" }, { entriesTruncated: true }]) {
    await assert.rejects(exportFile({ ...body, report: { ...report, ...change } }), /conversation_markdown_failed/u)
  }
  await assert.rejects(exportFile({ ...body, error: "busy" }), /conversation_markdown_failed/u)
})

test("Markdown checks the report address before reading any run steps", async () => {
  for (const mismatch of [{ workspaceId: "other" }, { conversationId: "elsewhere" }]) {
    const asked = []
    const agent = { ...entry, kind: "agent", relatedId: "run" }
    await assert.rejects(exportFile({ ...body, report: { ...report, entries: [agent], ...mismatch } }, asked),
      /conversation_markdown_failed/u)
    assert.deepEqual(asked, ["/api/codevalanche/workspaces/w/conversations/c/report?entries=all"])
  }
})

test("Markdown keeps legacy entries and repeated messages but never drops damaged turns", async () => {
  const legacy = { kind: "user", body: "First", createdAt: "now" }
  const text = await exportFile({ ok: true, report: { entries: [legacy, legacy,
    { ...legacy, kind: "future" }, { ...legacy, kind: "agent", relatedId: 7, changedPaths: [null, "a.txt"] }] } })
  assert.equal(text.match(/First/gu)?.length, 3)
  assert.match(text, /a\.txt/u)
  for (const bad of [null, [], { ...legacy, body: {} }, { ...legacy, createdAt: 1 }]) {
    await assert.rejects(exportFile({ ok: true, report: { entries: [legacy, bad] } }), /conversation_markdown_failed/u)
  }
})

// Invoke the production callbacks with transport and state writes supplied by this test.
async function readers(source) {
  return source.includes("readConversationHistoryResponse")
    ? import("../../lib/generated/contracts/workspace-routes/conversation-report.ts") : {}
}

test("side chat refuses unrelated or invalid reports without publishing an empty spare", async () => {
  const source = read("app/studio/_components/containers/useCodevalancheStudioSideChat.ts")
  const callback = source.split("const loadReport = useCallback(")[1].split(", [])")[0]
  let payload
  const loaded = []
  const load = runInNewContext(stripTypeScriptTypes("(" + callback + ")"), {
    ...await readers(source), codevalancheRoutePath: () => "/report",
    requestCodevalancheRoute: async () => Response.json(payload),
    keepSideChatHistory: (_, __, next) => next,
    resolveGenerationRef: { current: 0 },
    setLoaded: apply => loaded.push(apply(null)),
    setError() {}, presentCodevalancheStudioSideChatError: () => "failed",
  })
  for (const invalid of [{ ...report, workspaceId: "other" }, { ...report, conversationId: "other" },
    { ...report, entries: [] }, { ...report, entries: [null] }]) {
    payload = { ok: true, report: invalid }
    assert.equal(await load("w", "c"), "failed")
  }
  assert.equal(loaded.length, 0)
  payload = { ok: true, report: { entries: [] } }
  assert.equal(await load("w", "c"), "ok")
  payload = { ok: true, report: { ...report, entryTotal: 205, entryLimit: 80, entriesTruncated: true } }
  assert.equal(await load("w", "c"), "used")
  assert.equal(loaded[1].report.entries[0].body, "First")
  payload = { ok: true, report: { ...report, entryTotal: 3, entries: [null, entry, { ...entry, changedPaths: [42] }] } }
  assert.equal(await load("w", "c"), "used")
  assert.deepEqual(loaded[2].report.entries, [entry])
  assert.equal(loaded[2].report.entriesTruncated, true)
})

test("worker reports protect the warm cache from foreign history and broken entries", async () => {
  const source = read("app/studio/_components/CodevalancheStudioProjectWorkerPanel.tsx")
  const callback = source.split(".then(async response => {")[1].split(").catch(() =>")[0]
  const visible = []
  const written = []
  const load = runInNewContext(stripTypeScriptTypes("(async response => {" + callback + ")"), {
    ...await readers(source), target, current: true, controller: new AbortController(), key: "key",
    readCachedWorkerReport: () => null, historyPayload: (_, conversationReport) => ({ conversationReport }),
    applyStudioConversationHistoryCompletion: fresh => fresh, setLoaded: apply => visible.push(apply(null)),
    setFailure() {}, t: () => "unavailable",
    writeCachedWorkerReport: next => written.push(next),
  })
  for (const invalid of [{ ...body, agentLoopHistory: {} }, { ...body, agentLoopHistory: [{ id: "run", conversationId: "other" }] },
    { ...body, report: { ...report, entries: [null] } }, { ...body, report: { ...report, workspaceId: "other" } }]) {
    await assert.rejects(load(Response.json(invalid)), /unavailable/u)
  }
  assert.equal(written.length, 0)
  await load(Response.json({ ...body, agentLoopHistory: [{ id: "run", conversationId: " c " }] }))
  assert.equal(written[0].history[0].id, "run")
  assert.equal(written[0].report.entryTotal, 1)
  await load(Response.json({ ...body, report: { ...report, entryTotal: 2, entries: [entry, null] } }))
  assert.deepEqual(visible[1].report.entries, [entry])
  assert.equal(written.length, 1)
})

test("report generation follows native fields, complete query and default window", async t => {
  const { renderArchiveReads, archiveOutput, archiveContract, fromArchiveLog } =
    await import("../../scripts/contracts/generate-transfer-replies.mjs")
  const expected = read(archiveOutput)
  const serialized = read(archiveContract)
  const marker = "CV_STUDIO_ARCHIVE " + JSON.stringify(JSON.parse(serialized)) + "\r\n"
  assert.deepEqual(fromArchiveLog(marker), JSON.parse(serialized))
  for (const log of ["", "prefix " + marker, marker + marker]) assert.throws(() => fromArchiveLog(log))
  assert.equal(renderArchiveReads(read), expected)
  const cases = [
    ["entryLimit", 81, true], ["allQuery", "?entries=every", true],
    ["report.response.properties.report.properties.entryTotal.type", "string"],
    ["report.response.properties.report.properties.entriesTruncated.type", "string"],
    ["report.response.properties.report.properties.workspaceId.type", "integer"],
    ["report.response.properties.report.properties.entries.items.properties.body.type", "boolean"],
    ["report.response.properties.report.properties.entries.items.properties.createdAt.type", "boolean"],
    ["report.response.properties.agentLoopHistory.type", "object"],
    ["report.response.properties.report.properties.entries.items.properties.changedPaths.items.type", "integer"],
    ["report.response.properties.report.properties.entryLimit.anyOf.1.type", "string"],
    ["handoff.response.properties.source.properties.entries.items.properties.changedPaths.type", "string"],
    ["handoff.response.properties.source.properties.entries.items.properties.status.type", "boolean"],
    ["handoff.noStore", false], ["report.noStore", true], ["report.status", 201],
    ["deleted.properties.code.type", "integer"],
  ]
  for (const [path, value, generated] of cases) {
    const doc = JSON.parse(serialized)
    const keys = path.split(".")
    const field = keys.pop()
    const owner = keys.reduce((obj, key) => obj[key], doc)
    assert.notEqual(owner[field], value)
    owner[field] = value
    const changed = () => renderArchiveReads(file => {
      assert.equal(file, archiveContract)
      return JSON.stringify(doc)
    })
    if (generated) assert.notEqual(changed(), expected, path)
    else assert.throws(changed, /Studio archive contract:/u, path)
  }
  assert.equal(renderArchiveReads(read), expected)
  t.diagnostic("Report mutations: " + cases.length)
})
