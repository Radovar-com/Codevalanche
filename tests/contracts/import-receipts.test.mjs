import assert from "node:assert/strict"
import test from "node:test"
import * as view from "../../app/studio/settings/_components/codevalancheDesktopImportSectionModel.ts"
import { readFileSync } from "node:fs"
import "../../tests/helpers/codevalancheLocalizationTestBundles.mts"

const status = view.normalizeCodevalancheDesktopImportStatusPayload
const sources = view.normalizeCodevalancheDesktopImportSourcesPayload
const sync = view.normalizeCodevalancheDesktopImportAutosyncResponse
const manual = view.normalizeCodevalancheDesktopImportRunResponse
const archive = view.normalizeCodevalancheDesktopImportChatgptExportResponse
const record = { sourceId: "codex", id: "run", messagesImported: 4 }
const row = { sourceId: "codex", installed: true, available: true, conversationCount: 1 }

test("only complete HTTP receipts accept a successful import body", async () => {
  for (const code of [202, 206, 409, 500]) {
    const body = await view.readImportResponse(Response.json({ ok: true, runs: [record] }, { status: code }))
    assert.equal(manual(body).ok, false)
  }
  for (const response of [new Response("{"), Response.json({ ok: true, error: "failed" })]) {
    assert.equal(await view.readImportResponse(response), null)
  }
  const old = { ok: true, runs: [record] }
  assert.deepEqual(await view.readImportResponse({ json: async () => old }), old)
  assert.ok(manual(await view.readImportResponse(Response.json(old)), "codex").ok)
})

test("status and source discovery cannot turn unknown data into empty data", () => {
  for (const invalid of [null, {}, false, { enabled: "false" }]) {
    assert.equal(status({ ok: true, autosync: invalid, history: [] }).ok, false)
  }
  assert.equal(status({ ok: true, autosync: { enabled: true } }).ok, false)
  assert.ok(status({ ok: true, autosync: { enabled: false }, history: [] }).ok)
  for (const list of [null, undefined, {}, [null], [row, row], [row, {}], [{ ...row, conversationCount: 0.1 }]]) {
    assert.equal(sources({ ok: true, sources: list }).ok, false)
  }
  assert.ok(sources({ ok: true, sources: [row] }).ok)
  assert.ok(sources({ ok: true, sources: [] }).ok)
})

test("display-only import snapshots retain neighbours without confirming the whole list", async () => {
  const read = (op, body, code = 200) => view.readImportOverview(Response.json(body, { status: code }), op)
  const entries = { ok: true, sources: [row, null, { ...row, sourceId: "cursor" }] }
  const history = { ok: true, autosync: { enabled: false }, history: [record, {}, { ...record, id: "other" }] }
  const apps = await read("ImportSources", entries)
  const recent = await read("ImportStatus", history)
  assert.equal(apps.complete, false)
  assert.equal(recent.complete, false)
  assert.deepEqual(sources(apps.data).sources.map(app => app.sourceId), ["codex", "cursor"])
  assert.deepEqual(status(recent.data).status.history.map(run => run.id), ["run", "other"])
  const duplicate = await read("ImportSources", { ...entries, sources: [...entries.sources, row] })
  assert.equal(duplicate.complete, false)
  assert.deepEqual(sources(duplicate.data).sources.map(app => app.sourceId), ["cursor"])
  for (const [op, body, key] of [["ImportSources", entries, "sources"], ["ImportStatus", history, "history"]]) {
    assert.equal(await read(op, body, 202), null)
    assert.equal(await read(op, { ...body, error: "failed" }), null)
    assert.equal(await read(op, { ...body, [key]: [null] }), null)
    assert.equal((await read(op, { ...body, [key]: [] })).complete, true)
    assert.equal(await view.readImportResponse(Response.json(body), op), null)
  }
  assert.equal(await read("ImportStatus", { ...history, autosync: {} }), null)
})

test("a background sync acknowledgment must echo the requested switch", () => {
  assert.equal(sync({ ok: true }, false).ok, false)
  assert.equal(sync({ ok: true, autosync: { enabled: true } }, false).ok, false)
  assert.equal(sync({ ok: true, autosync: { enabled: "false" } }, false).ok, false)
  assert.ok(sync({ ok: true, autosync: { enabled: false } }, false).ok)
})

test("a manual receipt must match its source and can never be counted twice", () => {
  for (const rows of [[], [null], [{}], [record, record], [{ ...record, messagesImported: -1 }],
    [{ ...record, error: {} }], [{ ...record, mode: "autosync" }], [{ ...record, sourceId: "cursor" }]]) {
    assert.equal(manual({ ok: true, runs: rows }, "codex").ok, false)
  }
  assert.equal(manual({ ok: true, runs: [record, record] }, null).ok, false)
  assert.ok(manual({ ok: true, runs: [] }, null).ok)
  assert.ok(manual({ ok: true, runs: [record] }, "codex").ok)
})

test("the archive result belongs to a completed manual file import", () => {
  assert.equal(archive({ ok: true }).ok, false)
  assert.equal(archive({ ok: true, run: record }).ok, false)
  const run = { ...record, sourceId: "chatgpt-export", conversationsSkipped: 2 }
  assert.equal(archive({ ok: true, run }).run.conversationsSkipped, 2)
  assert.equal(archive({ ok: true, run: { ...run, conversationsSkipped: 1.5 } }).ok, false)
})

test("the import path is measured in UTF-16 code units after trimming", () => {
  const request = view.buildCodevalancheDesktopChatgptExportRequest
  assert.ok(request("  " + "🙂".repeat(1024) + " ").ok)
  assert.equal(request("🙂".repeat(1024) + "x").ok, false)
})

import { HookFixture, find, nodes, settle } from "../_helpers/codevalancheSettingsOwnershipHarness.mts"
import { presentCodevalancheFailure } from "../../lib/agent/codevalancheUserFacingFailure.ts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"

const section = "app/studio/settings/_components/CodevalancheDesktopImportSection.tsx"
const translator = createCodevalancheTranslator("en")
function mount(t, reply, get) {
  const request = async (url, init) => {
    if (init?.method === "POST") return reply(url, JSON.parse(init.body))
    if (get) return get(url)
    return { ok: true, status: 200, json: async () => url === view.CODEVALANCHE_DESKTOP_IMPORT_SOURCES_ENDPOINT
      ? { ok: true, sources: [{ ...row, label: "Codex" }] } : { ok: true, autosync: { enabled: false }, history: [] } }
  }
  const card = new HookFixture().load(section, ["CodevalancheDesktopImportSourceCard"], {
    ImportSourceLogo: "logo", Button: "button", settingsT: translator.t, SETTINGS_ROW_LABEL_CLASS: "", SETTINGS_ROW_DESCRIPTION_CLASS: "",
  }).leaf()
  const fixture = new HookFixture().load(section, ["CodevalancheDesktopImportSection"], {
    ...view, requestCodevalancheRoute: request, CodevalancheDesktopImportSourceCard: card, ImportSourceLogo: "logo",
    presentCodevalancheFailure, settingsT: translator.t, useRouter: () => ({ refresh() {} }),
    Button: "button", Input: "input", Switch: "switch", LoadingState: "loading-state", EmptyState: "empty-state",
    ErrorState: "error-state", Skeleton: "skeleton", SkeletonRegion: "skeleton-region", ChevronDown: "svg", ChevronRight: "svg",
    ALL_SOURCES_RUNNING: "__all__", ImportConversationSearch: "import-search", CodevalancheSettingsFailureText: "failure-text", SETTINGS_CARD_CLASS: "",
    SETTINGS_GROUP_CLASS: "", SETTINGS_GROUP_TITLE_CLASS: "", SETTINGS_PAGE_CLASS: "", SETTINGS_PAGE_TITLE_CLASS: "",
    SETTINGS_ROW_DESCRIPTION_CLASS: "", SETTINGS_ROW_LABEL_CLASS: "",
  })
  t.after(() => fixture.unmount())
  fixture.render({ canManage: true })
  return fixture
}
const alerts = fixture => JSON.stringify(nodes(fixture.tree).filter(node => node.props.role === "alert"))
for (const [code, enabled] of [[202, true], [206, true], [200, false]]) {
  test("Import does not retain an unconfirmed background sync switch " + code, async t => {
    const requests = []
    const fixture = mount(t, (url, body) => {
      requests.push([url, body])
      return { status: code, ok: true, json: async () => ({ ok: true, autosync: { enabled } }) }
    })
    await settle()
    fixture.render()
    find(fixture.tree, node => node.type === "switch").props.onCheckedChange(true)
    await settle()
    fixture.render()
    assert.deepEqual(requests, [[view.CODEVALANCHE_DESKTOP_IMPORT_AUTOSYNC_ENDPOINT, { enabled: true }]])
    assert.match(alerts(fixture), /CV-IMPORT-004/u)
    assert.equal(find(fixture.tree, node => node.type === "switch").props.checked, false)
  })
}

test("import lists retain good rows but only the latest complete refresh unlocks actions", async t => {
  const posts = []
  const pending = []
  const fixture = mount(t, url => posts.push(url), url => new Promise(resolve => {
    pending.push(mixed => {
      const readingApps = url === view.CODEVALANCHE_DESKTOP_IMPORT_SOURCES_ENDPOINT
      const entries = readingApps ? [{ ...row, label: "Codex" }] : [record]
      if (mixed) entries.push(null)
      resolve(Response.json(readingApps ? { ok: true, sources: entries }
        : { ok: true, autosync: { enabled: false }, history: entries }))
    })
  }))
  const finish = async (index, mixed) => {
    pending[index](mixed)
    pending[index + 1](mixed)
    await settle()
    fixture.render()
  }
  const autosync = () => find(fixture.tree, node => node.type === "switch").props
  const app = () => find(fixture.tree, node => node.type === "button" && node.props.children === translator.t("common.import")).props
  await finish(0, true)
  assert.equal(app().disabled, true)
  assert.equal(autosync().disabled, true)
  app().onClick()
  autosync().onCheckedChange(true)
  await settle()
  assert.deepEqual(posts, [])
  const retry = () => {
    find(fixture.tree, node => node.type === "error-state").props.onRetry()
    fixture.render()
  }
  retry()
  retry()
  await finish(4, true)
  await finish(2, false)
  assert.equal(app().disabled, true)
  assert.equal(autosync().disabled, true)
  retry()
  await finish(6, false)
  assert.equal(app().disabled, false)
  assert.equal(autosync().disabled, false)
})

test("Import refuses a result for a different source in the selected row", async t => {
  const requests = []
  const fixture = mount(t, (url, body) => {
    requests.push([url, body])
    return { status: 200, ok: true, json: async () => ({ ok: true, runs: [{ ...record, sourceId: "cursor" }] }) }
  })
  await settle()
  fixture.render()
  find(fixture.tree, node => node.type === "button" && node.props.children === translator.t("common.import")).props.onClick()
  await settle()
  fixture.render()
  assert.deepEqual(requests, [[view.CODEVALANCHE_DESKTOP_IMPORT_RUN_ENDPOINT, { sourceId: row.sourceId }]])
  assert.match(alerts(fixture), /CV-IMPORT-001/u)
})

test("import history distinguishes a damaged receipt from a genuine zero count", () => {
  const snapshot = history => status({ ok: true, autosync: { enabled: false }, history })
  assert.equal(snapshot([null]).ok, false)
  assert.equal(snapshot([{ ...record, messagesImported: "0" }]).ok, false)
  assert.ok(snapshot([{ ...record, messagesImported: 0, mode: "autosync" }]).ok)
})

test("Rust import responses and their client policy cannot silently diverge", async () => {
  const { importPolicy } = await import("../../scripts/contracts/generate-import-source-types.mjs")
  const { archiveImportWire } = await import("../../scripts/contracts/archive-import-wire.mjs")
  const { importReadPolicy } = await import("../../lib/generated/contracts/import-source/index.ts")
  const read = path => readFileSync(path, "utf8").replaceAll("\r", "")
  const base = "desktop/native/rust/codevalanche-conversations/src/imports/"
  const engine = "desktop/native/rust/codevalanche-conversation-import/src/"
  assert.deepEqual(importPolicy(read), importReadPolicy)
  for (const [file, from, to] of [
    [base + "wire.rs", "SUCCESS: u16 = 200", "SUCCESS: u16 = 202"],
    ["desktop/native/rust/codevalanche-conversations/src/routes.rs", "/import/sources", "/import/apps"],
    [base + "http.rs", "service.manual_response(", "service.other("],
    [base + "http.rs", 'body.field("enabled")', 'body.field("on")'],
    [base + "wire/operations.rs", "PATH_MAX: usize = 2048", "PATH_MAX: usize = 2000"],
    [base + "wire/operations.rs", "PREVIEW_HEX: usize = 64", "PREVIEW_HEX: usize = 40"],
    [base + "wire/records.rs", 'runs: Vec<ImportRun> => "runs"', 'runs: Vec<ImportRun> => "rows"'],
    [base + "wire/records.rs", 'record!(Autosync {\n    ok: Success => "ok",\n    autosync: AutosyncState => "autosync"', 'record!(Autosync {\n    ok: Success => "ok",\n    autosync: AutosyncState => "sync"'],
    [base + "mod.rs", '"chatgpt-export",', '"export",'],
    [engine + "engine_sync.rs", "pub messages_imported: usize", "pub messages_imported: String"],
    [engine + "engine_sync.rs", "pub conversations_skipped: Option<usize>", "pub skipped: Option<usize>"],
    [engine + "js_string.rs", "self.0.len()", "self.0.len() + 1"],
  ]) {
    const source = read(file)
    const changed = source.replace(from, to)
    assert.notEqual(changed, source, from)
    let policy
    const readChanged = path => path === file ? changed : read(path)
    try { policy = importPolicy(readChanged) }
    catch (error) { assert.match(error.message, /^Import contract:/u); continue }
    // An address reaches the screen through the operation itself, not through these limits.
    if (file.endsWith("/routes.rs")) assert.equal(archiveImportWire(readChanged).operations.ImportSources.path, "/api/codevalanche-desktop" + to)
    else assert.notDeepEqual(policy, importReadPolicy, from)
  }
})
