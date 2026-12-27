import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import { runInNewContext } from "node:vm"
import * as readers from "../../lib/generated/contracts/workspace-routes/conversation-report.ts"
import { renderConversationReport, reportOutput } from "../../scripts/contracts/generate-conversation-report.mjs"

const read = file => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
const target = { workspaceId: "w", conversationId: "c" }
const entry = { id: "m", createdAt: "now", kind: "user", body: "old" }
const other = { ...entry, id: "n", kind: "agent", origin: { taskId: "fork", providerId: null } }
const report = { workspaceId: "w", entries: [entry, other] }
const slice = { selectedConversationId: "c", selectedConversationArchived: false, conversationReport: report,
  agentLoopHistory: [], startProvenance: null }
const page = { total: 5, returned: 2, limit: 2, olderRemaining: 3, revisionChanged: false }
const body = { ok: true, slice }
const scoped = fields => ({ ...body, slice: { ...slice, ...fields } })
const reported = fields => scoped({ conversationReport: { ...report, ...fields } })
const ui = "app/studio/_components/"
const owner = read(ui + "useStudioConversationResourceOwner.ts")
const history = read(ui + "containers/useStudioConversationHistory.ts")
test("display-only defaults keep reduced historical entries readable without inventing saved file changes", async () => {
  const panel = read(ui + "codevalancheStudioChatPanelModel.ts")
  const rows = read(ui + "codevalancheStudioChatTranscriptRow.tsx")
  const projector = panel.split("export function projectCodevalancheStudioChangedFileEvidence")[1]
    .split("\nexport function formatLatestAgentRunChatBody")[0]
  const project = runInNewContext(stripTypeScriptTypes("(function project" + projector + ")"))
  const fields = rows.split("const changedFileEvidence = projectCodevalancheStudioChangedFileEvidence(")[1]
    .split("\n    return withSteerReceipts")[0]
  const label = rows.split("statusLabel={entry.relatedId ? ")[1].split("}\n")[0]
  const show = runInNewContext("(entry => ({ evidence: project(" + fields + ', label: entry.relatedId ? ' + label + " }))", {
    project, input: {}, relatedRun: {}, isReadableCodevalancheDesktopAssistantConversationEntry: () => false,
  })
  const native = { ...entry, changedPaths: ["one"], changedFiles: [{ path: "one" }], changedFileDiffs: [{ path: "one" }], statusLabel: "Ready" }
  const clipped = { ...other, statusLabel: {} }
  for (const source of [owner, history]) {
    const result = await handler(source)(Response.json(reported({ entries: [native, clipped] })))
    const [intact, reduced] = result.slice.conversationReport.entries
    const a = show(intact), b = show(reduced)
    assert.equal(a.label, "Ready")
    assert.equal(b.label, null)
    for (const key of ["changedPaths", "changedFiles", "changedFileDiffs"]) {
      assert.equal(JSON.stringify(a.evidence[key]), JSON.stringify(native[key]))
      assert.equal(b.evidence[key].length, 0)
      assert.equal(Object.hasOwn(reduced, key), false)
    }
  }
})

function handler(source, context = {}) {
  const block = source.split(".then(async (response) => {")[1].split("\n      })")[0]
  return runInNewContext(stripTypeScriptTypes("(async (response) => {" + block + "\n})"), {
    ...readers, ...target, input: target, createCodevalancheStudioRequestError: () => Error("invalid"),
    isPermanentlyDeletedConversation: (status, code) => status === 410 && code === "conversation_permanently_deleted",
    StudioContainerError: Error, STUDIO_CONTAINER_ERROR_CODE: { conversationHistoryReadFailed: "invalid" },
    studioT: () => "invalid", ...context,
  })
}

for (const [label, source] of [["switch", owner], ["older page", history]]) {
  const decode = handler(source)
  const ask = (value, status = 200) => decode(Response.json(value, { status }))
  test(label + " accepts a native bounded page and old rows without page metadata", async () => {
    const current = await ask({ ...reported({ entryTotal: 5, entryLimit: null, entriesTruncated: false }), page, revision: "r" })
    assert.deepEqual(current.slice.conversationReport.entries, [entry, other])
    assert.equal(current.page.total, 5)
    assert.equal(current.revision, "r")
    const old = await ask(body)
    assert.deepEqual(old.slice.conversationReport.entries, [entry, other])
  })
  test(label + " rejects a malformed reply and wrong HTTP outcome", async () => {
    for (const status of [202, 206, 403]) await assert.rejects(ask(body, status))
    await assert.rejects(decode(new Response("{")))
    for (const bad of [{ ...body, ok: 1 }, { ...body, error: "busy" }, { ...body, revision: 1 }, reported({ promptPresets: [null] }), reported({ workspaceName: [] }),
      { ok: true }, { ok: true, slice: [] }, scoped({ selectedConversationArchived: "false" }),
      scoped({ startProvenance: "bad" }), scoped({ agentLoopHistory: {} })]) await assert.rejects(ask(bad))
  })
  test(label + " never merges a different workspace or thread", async () => {
    for (const bad of [{ ...body, conversationId: "x" }, { ...body, selectedConversationId: "x" }, scoped({ selectedConversationId: "x" }),
      scoped({ workspaceId: "x" }), reported({ workspaceId: "x" }), reported({ workspaceId: undefined }),
      reported({ conversationId: "x" })]) await assert.rejects(ask(bad))
  })
  test(label + " rejects contradictory limits and cursor metadata", async () => {
    for (const bad of [{ total: 1 }, { total: 6 }, { limit: 1 }, { returned: 1 }, { olderRemaining: 4 },
      { returned: 2.1 }, { total: Number.MAX_SAFE_INTEGER + 1 }, { revisionChanged: "false" }]) {
      await assert.rejects(ask({ ...reported({ entryTotal: 5 }), page: { ...page, ...bad } }))
    }
    for (const bad of [{ entryTotal: 1 }, { entryTotal: "2" }, { entryLimit: 0 }, { entriesTruncated: 1 }]) {
      await assert.rejects(ask(reported(bad)))
    }
  })
  test(label + " retains known rows beside damaged ones and never reports them as complete", async () => {
    const entries = [null, entry, { ...entry, id: "bad", body: 2 }, other, { ...entry, id: "bad2", changedPaths: [{}] },
      { ...entry, id: "bad3", workspaceId: "x" }, { ...entry, body: "duplicate" }, { ...entry, id: "bad4", attachments: [{}] }]
    const result = await ask(reported({ entries, entryTotal: entries.length }))
    assert.deepEqual(result.slice.conversationReport.entries, [entry, other])
    assert.equal(result.slice.conversationReport.entryTotal, entries.length)
    assert.equal(result.slice.conversationReport.entriesTruncated, true)
    assert.equal(result.damaged, true)
    assert.equal(result.slice.conversationReport.entries[1].origin.taskId, "fork")
  })
  test(label + " never turns an unreadable page into an empty success", async () => {
    for (const entries of [[null], [[]], [{}], [{ ...entry, createdAt: null }], [{ ...entry, id: "" }]]) {
      await assert.rejects(ask(reported({ entries })))
    }
    const empty = await ask(reported({ entries: [], entryTotal: 0 }))
    assert.deepEqual(empty.slice.conversationReport.entries, [])
  })
  test(label + " isolates damaged legacy run history without removing the conversation", async () => {
    const run = { id: "run", conversationId: " c " }
    const result = await ask(scoped({ agentLoopHistory: [{ id: "foreign", conversationId: "x" }, run, 2] }))
    assert.deepEqual(result.slice.agentLoopHistory, [run])
    assert.equal(result.damaged, true)
    assert.deepEqual(result.slice.conversationReport.entries, [entry, other])
  })
}
test("a damaged first page can be shown but never warmed into the revision cache", async () => {
  const publish = owner.split("const publishConversationSlice = ")[1].split("\n    const read = ")[0]
  const cached = [], pending = []
  const send = runInNewContext(stripTypeScriptTypes("(" + publish + ")"), {
    flight: { ticket: 1 }, conversationRequestTicketRef: { current: 1 },
    controller: { signal: { aborted: false } }, input: { ...target, revision: "r" },
    conversationSubject: {}, conversationStoreRef: { current: {} }, rememberStudioConversationSlice: (_, row) => cached.push(row),
    setPendingConversationSlice: row => pending.push(row), setPendingConversationNavigation: () => {},
  })
  send(await handler(owner)(Response.json(reported({ entries: [entry, null] }))))
  assert.equal(pending.length, 1)
  assert.equal(pending[0].damaged, true)
  assert.equal(cached.length, 0)
  send(await handler(owner)(Response.json({ ...body, revision: "new" })))
  assert.equal(cached.length, 1)
  assert.equal(cached[0].revision, "new")
})
test("generation retains the native wire and stops a renamed field, wrong handler or page counter", () => {
  const root = "desktop/native/rust/codevalanche-conversations/src/"
  assert.equal(renderConversationReport(read), read(reportOutput))
  for (const [path, from, to] of [
    ["projection/reports", "pub selected_conversation_id: String,", "pub selected_conversation_id: bool,"],
    ["projection/reports", "workspace_id: wid.into()", "workspace_id: cid.into()"],
    ["projection/reports", "selected_conversation_id: cid,", "selected_conversation_id: other,"],
    ["projection/reports", '"returned".into()', '"retired".into()'],
    ["projection/reports", "pub revision: JsString,", "pub revision: String,"],
    ["conversation_http", "projection::slice_with_send_prompts(ctx, wid, cid,", "projection::other(ctx, wid, cid,"],
  ]) {
    const key = root + path + ".rs"
    const altered = read(key).replace(from, to)
    assert.notEqual(altered, read(key))
    assert.throws(() => renderConversationReport(file => file === key ? altered : read(file)), /Conversation report contract/u)
  }
})

test("older-page delivery keeps mixed rows incomplete through the real merge and never caches the combined view", async () => {
  const calls = [], remembered = [], shown = [], flagged = []
  const accepted = await handler(history)(Response.json({ ...reported({ entries: [entry, null], entryTotal: 5 }),
    revision: "r", page }))
  const carry = history.split(".then((result) => {")[1].split("\n      }, () => {")[0]
  const deliver = runInNewContext(stripTypeScriptTypes("((result) => {" + carry + "\n})"), {
    controller: { signal: { aborted: false } }, ticket: 1, ticketRef: { current: 1 },
    failuresRef: {}, setFailedFor() {}, setAsk() {}, latestRef: { current: { revision: "r", entryTotal: 5 } },
    ...target, onPageRef: { current: row => calls.push(row) },
  })
  deliver(accepted)
  assert.equal(calls[0].damaged, true)
  assert.equal(calls[0].windowAuthority, "current")
  const resource = read(ui + "containers/studioConversationResource.ts")
  const merge = resource.split("export function mergeStudioConversationHistoryPage(")[1].split("\n}")[0]
  const mergeStudioConversationHistoryPage = runInNewContext(stripTypeScriptTypes("(function(" + merge + "\n})"))
  const view = { selected: { workspace: { id: "w" }, selectedConversationId: "c", agentLoopHistory: [], startProvenance: null,
    conversationReport: { ...report, entries: [other], entryTotal: 5 } }, report, damaged: false }
  const receive = owner.split("const rememberHistoryPage = useCallback(")[1].split("\n  }, [conversationSubject,")[0]
  const publish = runInNewContext(stripTypeScriptTypes("(" + receive + "\n})"), {
    historyViewRef: { current: view }, setDamagedPage: value => flagged.push(value), mergeStudioConversationHistoryPage,
    conversationStoreRef: { current: {} }, conversationSubject: {}, rememberStudioConversationSlice: row => remembered.push(row),
    setCompletedConversationHistory: value => shown.push(value),
  })
  publish(calls[0])
  assert.equal(flagged[0], report)
  assert.equal(remembered.length, 0)
  assert.equal(shown[0].slice.conversationReport.entries.map(row => row.id).join(), "m,n")
  const status = owner.split("  const historyStatus = ")[1].split("\n  /**")[0]
  for (const current of ["complete", "partial"]) {
    assert.equal(runInNewContext("(" + status + ")", {
      damaged: true, unconfirmedHistoryReport: null, conversationHistoryLoad: { status: current },
    }), "incomplete")
  }
  view.damaged = true
  publish({ ...calls[0], damaged: false })
  assert.equal(remembered.length, 0)
})

test("empty older edge after a revision change stays distinct from a missing first page", async () => {
  const value = { ...reported({ entryTotal: 2, entries: [] }), page: { total: 2, revisionChanged: true, returned: 0 } }
  await assert.rejects(handler(owner)(Response.json(value)))
  const result = await handler(history)(Response.json(value))
  assert.equal(result.page.revisionChanged, true)
  assert.deepEqual(result.slice.conversationReport.entries, [])
})

for (const [label, source] of [["switch", owner], ["older page", history]]) {
  test(label + " checks the native cursor against the first raw row before discarding damaged neighbors", async () => {
    const ask = value => handler(source)(Response.json(value))
    const cursor = { ...page, oldestEntryId: entry.id, oldestEntryCreatedAt: entry.createdAt }
    for (const bad of [{ oldestEntryId: "other" }, { oldestEntryCreatedAt: "different" }]) {
      await assert.rejects(ask({ ...body, page: { ...cursor, ...bad } }))
    }
    await assert.rejects(ask({ ...reported({ entries: [] }), page: { total: 0, oldestEntryId: entry.id } }))
    const result = await ask({ ...reported({ entries: [{ ...entry, body: false }, other] }), page: cursor })
    assert.deepEqual(result.slice.conversationReport.entries, [other])
    assert.equal(result.damaged, true)
  })
}

test("the switch forwards only validated refusal fields to the Studio message reader", async () => {
  const refusals = []
  const decode = handler(owner, { createCodevalancheStudioRequestError: failure => {
    refusals.push(JSON.parse(JSON.stringify(failure)))
    return Error("invalid")
  } })
  for (const fault of [{ code: "busy", error: { text: "bad" }, errorCode: 23, extra: true },
    { code: {}, errorCode: "not_found", error: "Gone" }, []]) {
    await assert.rejects(decode(Response.json(fault, { status: 404 })))
  }
  assert.deepEqual(refusals, [{ code: "busy" }, { errorCode: "not_found", error: "Gone" }, {}])
})

test("slice generation refuses a cursor built from a different row", () => {
  const path = "desktop/native/rust/codevalanche-conversations/src/projection/reports.rs"
  const changed = read(path).replace("let oldest = report.entries.first();", "let oldest = report.entries.last();")
  assert.notEqual(changed, read(path))
  assert.throws(() => renderConversationReport(file => file === path ? changed : read(file)), /Conversation report contract/u)
})

for (const [label, source] of [["switch", owner], ["older page", history]]) {
  const ask = value => handler(source)(Response.json(value))
  const file = { id: "f", kind: "image", fileName: "photo.png", mimeType: "image/png", sizeBytes: 123 }
  test(label + " keeps old attachment rows and counts native message fields in Unicode scalars", async () => {
    const limits = { id: 160, fileName: 240, mimeType: 160, batchId: 96, sourcePath: 1024 }
    const edge = Object.fromEntries(Object.entries(limits).map(([field, n]) => [field, "🚲".repeat(n)]))
    const image = { ...file, ...edge, origin: "agent", generatedImageId: "a".repeat(64) }
    const valid = { ...entry, attachments: [file, image, ...Array(10).fill(file)] }
    const rejected = [
      ...Object.keys(edge).map(field => ({ ...image, [field]: edge[field] + "a" })),
      { ...file, id: "\ud800" }, { ...file, fileName: "" }, { ...file, origin: "other" }, { ...file, sourcePath: {} },
      { ...file, batchId: 1 }, { ...image, generatedImageId: "A".repeat(64) }, { ...image, previewUrl: 1 },
    ].map((attachment, n) => ({ ...entry, id: "bad" + n, attachments: [attachment] }))
    const entries = [valid, ...rejected, { ...entry, id: "large", attachments: Array(13).fill(file) }, other]
    const result = await ask(reported({ entries }))
    assert.equal(result.slice.conversationReport.entries.length, 2)
    assert.deepEqual(result.slice.conversationReport.entries, [valid, other])
    assert.equal(result.damaged, true)
    assert.equal(result.slice.conversationReport.entriesTruncated, true)
  })
  test(label + " protects transcript rendering from malformed run attachments and paths without dropping messages", async () => {
    const old = { id: "old" }
    const run = { id: "present", conversationId: " c ", attachments: [{ ...file, batchId: "b" }],
      status: "completed", durationMs: 42, changedPaths: ["one"] }
    const invalid = [{ attachments: "bad" }, { attachments: [null] }, { attachments: [{ ...file, sizeBytes: "1" }] },
      { attachments: [{ ...file, sourcePath: {} }] }, { changedPaths: [null] }, { durationMs: -1 }, { status: {} }]
    const agentLoopHistory = [old, ...invalid.map((fields, n) => ({ ...run, ...fields, id: "bad" + n })), run]
    const result = await ask(scoped({ agentLoopHistory }))
    assert.deepEqual(result.slice.agentLoopHistory, [old, run])
    assert.deepEqual(result.slice.conversationReport.entries, [entry, other])
    assert.equal(result.damaged, true)
  })
}

test("slice generation follows native attachment limits and rejects changes to units and fields", () => {
  const path = "desktop/native/rust/codevalanche-conversations/src/messages/schema.rs"
  const emit = (before, after) => {
    const changed = read(path).replace(before, after)
    assert.notEqual(changed, read(path))
    return renderConversationReport(file => file === path ? changed : read(file))
  }
  assert.notEqual(emit('("fileName", 1, 240)', '("fileName", 1, 241)'), read(reportOutput))
  assert.throws(() => emit("s.chars().count()", "s.len()"), /attachment validation/u)
  assert.throws(() => emit('("sourcePath", 1024)', '("removed", 1024)'), /attachment field bounds/u)
})
