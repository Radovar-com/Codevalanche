import * as operations from "../../lib/generated/contracts/workspace-routes/plugin-operations.ts"
import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { createHookHost, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"
import * as model from "../../app/studio/settings/_components/codevalancheDesktopPluginsSectionModel.ts"
import * as readers from "../../lib/desktop/plugins/readPluginSnapshot.ts"
import { renderPluginReads, pluginOutput } from "../../scripts/contracts/generate-settings-reads.mjs"

const id = "mcp:user:alpha"
const entry = { id, kind: "mcp", name: "Alpha", description: "", origin: "user", sourceLabel: "Example", catalogId: null,
  iconId: "generic", enabled: true, effectiveEnabled: true, workspaceOverride: null, harnessManaged: false, harnesses: ["codex"],
  mcp: { type: "stdio", command: "example", args: [], envNames: [] }, pluginDir: null, builtinToolNames: [] }
const catalog = { id: "sample", kind: "mcp", name: "Alpha", descriptionKey: "sample", iconId: "generic", sourceLabel: "",
  sourceUrl: "", installKind: "mcp-http", installUrl: null, installCommand: null, availability: "installed",
  matchedEntryIds: [id], verifiedAt: "", sources: [] }
const registry = { claudeMcpAuthority: false, imports: { claudeCode: null, codex: null }, entries: [entry] }
const base = { ok: true, workspaceId: "one", platform: "win32", registry, catalog: [catalog] }
const launch = { codex: { harness: "codex", enabledEntryIds: [id] }, claudeCode: { harness: "claude-code", enabledEntryIds: [] } }
const posted = (snapshot: object, body: Record<string, unknown>, status = 200) =>
  readers.readPluginReceipt(Response.json(snapshot, { status }), "one", body)
const read = (file: string) => readFileSync(file, "utf8").replaceAll("\r", "")

test("plugin reference reads preserve older launch plans and exclude ambiguous or blocked names", async () => {
  const pick = (body: object, status = 200) => readers.readPluginReferences(Response.json(body, { status }), "one", "codex")
  const old = { ok: true, workspaceId: "one", launch: { codex: { enabledEntryIds: [id] } },
    registry: { entries: [{ id, effectiveEnabled: true, name: "Alpha", kind: "mcp", harnesses: ["codex"], mcp: {} }] } }
  assert.deepEqual(await pick(old), { names: ["Alpha"], incomplete: false })
  for (const patch of [{ ok: false }, { error: "failed" }, { workspaceId: "two" }, { launch: { codex: launch.claudeCode } }]) {
    assert.equal(await pick({ ...old, ...patch }), null)
  }
  assert.equal(await pick(old, 503), null)
  const mixed = { ...old, registry: { entries: [entry, { ...entry, id: "bad", name: 7 }] } }
  assert.deepEqual(await pick(mixed), { names: ["Alpha"], incomplete: true })
  assert.deepEqual(await pick({ ...old, registry: { entries: [entry, { id }] } }), { names: [], incomplete: true })
  const connectors = { items: [{ entryId: id, state: "needs_sign_in" }] }
  assert.deepEqual(await pick({ ...old, connectors }), { names: [], incomplete: false })
  assert.deepEqual(await pick({ ...old, registry: { entries: [{ ...entry, startupProblem: "failed" }] } }), { names: [], incomplete: false })
})

test("plugin snapshots keep valid neighbors without confirming a partial operation", async () => {
  const load = (value: object) => readers.readPluginRegistry(Response.json(value), "one")
  assert.equal((await load(base))?.incomplete, false)
  assert.equal((await load({ ...base, launch }))?.incomplete, false)
  assert.equal(await load({ ...base, workspaceId: null }), null)
  assert.equal(await load({ ...base, ok: true, error: "refused" }), null)
  assert.equal(await readers.readPluginRegistry(new Response("{"), "one"), null)
  for (const extra of [
    { registry: { ...registry, entries: [entry, { ...entry, id: "bad", harnesses: null }] } },
    { catalog: [catalog, { ...catalog, id: "bad", matchedEntryIds: 2 }] },
  ]) {
    const mixed = { ...base, ...extra }
    const result = await load(mixed)
    assert.equal(result?.incomplete, true)
    assert.deepEqual(result?.snapshot.registry.entries.map(row => row.id), [id])
    assert.deepEqual(result?.snapshot.catalog.map(row => row.id), ["sample"])
    assert.equal((await posted(mixed, { action: "set_enabled", entryId: id, enabled: true })).ok, false)
  }
})

test("a server named with a space at its end stays listed, and only repeated ids are dropped", async () => {
  const spaced = { ...entry, id: "mcp:claude-code:docs ", name: "docs ", origin: "claude-code", harnesses: ["claude-code"] }
  const page = { ...base, launch: { ...launch, claudeCode: { harness: "claude-code", enabledEntryIds: [spaced.id] } },
    registry: { ...registry, entries: [entry, spaced] }, catalog: [{ ...catalog, matchedEntryIds: [id, spaced.id] }] }
  const load = (value: object) => readers.readPluginRegistry(Response.json(value), "one")
  const listed = await load(page)
  assert.equal(listed?.incomplete, false)
  assert.deepEqual(listed?.snapshot.registry.entries.map(row => [row.id, row.name]), [[id, "Alpha"], [spaced.id, "docs "]])
  assert.deepEqual(listed?.snapshot.launch?.claudeCode?.enabledEntryIds, [spaced.id])
  assert.equal((await posted(page, { action: "set_enabled", entryId: spaced.id, enabled: true })).ok, true)
  // "docs" and "docs " are two servers. The same id twice is not.
  const trimmed = { ...spaced, id: spaced.id.trim(), name: "docs" }
  assert.equal((await load({ ...page, registry: { ...registry, entries: [trimmed, spaced] } }))?.snapshot.registry.entries.length, 2)
  const repeated = await load({ ...page, registry: { ...registry, entries: [spaced, entry, { ...spaced, name: "Other" }] } })
  assert.equal(repeated?.incomplete, true)
  assert.deepEqual(repeated?.snapshot.registry.entries.map(row => row.id), [id])
})

test("plugin receipts require the requested scope, entry, operation and state", async () => {
  const change = { action: "set_enabled", entryId: id, enabled: false }
  const override = { ...base, registry: { ...registry, entries: [{ ...entry, workspaceOverride: false, effectiveEnabled: false }] } }
  const local = { ...change, scope: "workspace" }
  assert.equal((await posted(override, local)).ok, true)
  assert.equal((await posted(override, change)).ok, false)
  assert.equal((await posted(override, { ...local, workspaceId: "other" })).ok, false)
  assert.equal((await posted(override, { ...local, entryId: "other" })).ok, false)
  for (const patch of [{ workspaceId: "other" }, { action: "remove" }, { entryId: id }, { error: "failed" }]) {
    assert.equal((await posted({ ...override, ...patch }, local)).ok, false)
  }
  assert.equal((await posted(override, local, 409)).ok, false)
  assert.deepEqual(await posted({ ok: false, error: "plugin_not_found" }, local, 404), { ok: false, error: "plugin_not_found" })
  const remove = { action: "remove", entryId: id }
  assert.equal((await posted(base, remove)).ok, false)
  assert.equal((await posted({ ...base, registry: { ...registry, entries: [] }, catalog: [] }, remove)).ok, true)
  assert.equal((await posted({ ...base, entryId: id }, { action: "add_mcp", name: "Alpha" })).ok, true)
  const long = "x".repeat(119)
  const truncated = { ...base, entryId: id, registry: { ...registry, entries: [{ ...entry, name: long }] } }
  assert.equal((await posted(truncated, { action: "add_mcp", name: long + "🚀a" })).ok, true)
  assert.equal((await posted(truncated, { action: "add_mcp", name: long + "a" })).ok, false)
  assert.equal((await posted({ ...base, entryId: id }, { action: "add_mcp", name: "Another" })).ok, false)
  const record = { ...entry, id: "mcp:catalog:alpha", origin: "catalog", catalogId: "sample",
    mcp: { type: "http", url: "https://example.test/", headerNames: [] } }
  const install = { action: "install_catalog", catalogId: "sample" }
  const installed = { ...base, registry: { ...registry, entries: [record] }, entryId: record.id,
    catalog: [{ ...catalog, matchedEntryIds: [record.id] }] }
  assert.equal((await posted(installed, install)).ok, true)
  assert.equal((await posted({ ...installed, catalog: [catalog] }, install)).ok, false)
  assert.equal((await posted({ ...base, entryId: id }, install)).ok, false)
  assert.equal((await posted({ ...base, entryId: id }, { action: "install_catalog", catalogId: "another" })).ok, false)
})

test("plugin imports match their source and an absent receipt never means success", async () => {
  const stats = { added: 1, updated: 0 }
  const imported = { codex: stats, "claude-code": stats }
  const update = { action: "import", source: "all" }
  const after = { ...base, registry: { ...registry, imports: { codex: "2026-01-01", claudeCode: "2026-01-01" } } }
  assert.equal((await posted({ ...after, imported }, update)).ok, true)
  assert.equal((await posted({ ...base, imported }, update)).ok, false)
  assert.equal((await posted({ ...after, imported: { codex: stats } }, update)).ok, false)
  assert.equal((await posted({ ...after, imported: { ...imported, codex: { ...stats, added: -1 } } }, update)).ok, false)
  const undo = { action: "undo_import" }
  assert.equal((await posted({ ...base, undoneImport: { removed: 1 } }, undo)).ok, true)
  assert.equal((await posted({ ...base, imported }, undo)).ok, false)
  assert.equal((await posted(base, { action: "check_codex_plugins" })).ok, false)
  assert.equal((await posted({ ...base, codexAvailable: [] }, { action: "check_codex_plugins" })).ok, true)
  assert.equal(readers.isPluginRegistryAction("sign_in_git"), false)
  assert.equal(readers.isPluginRegistryAction("verify_local_mcp"), false)
})

test("plugin readers follow Rust enum, projection and action changes", () => {
  const current = renderPluginReads(read)
  assert.equal(current, read(pluginOutput))
  const mutate = (before: string, after: string) => renderPluginReads((file: string) => read(file).replaceAll(before, after))
  assert.throws(() => mutate("ch.len_utf16()", "ch.len_utf8()"), /plugin name units/)
  assert.notEqual(mutate('["mcp", "plugin", "builtin"]', '["mcp", "new-kind", "builtin"]'), current)
  assert.throws(() => mutate('"enabledEntryIds": plan', '"other": plan'), /plugin snapshot/)
  assert.throws(() => mutate('"matchedEntryIds":matches', '"other":matches'), /plugin field/)
  assert.throws(() => mutate('detail["entryId"]', 'detail["key"]'), /plugin receipts/)
})

const settle = async () => { for (let turn = 0; turn < 4; turn++) await new Promise(resolve => setImmediate(resolve)) }
function* nodes(item: any): Generator<any> {
  if (Array.isArray(item)) { for (const child of item) yield* nodes(child); return }
  if (!item?.props) return
  yield item
  yield* nodes(item.props.children)
}
function mocks(file: string) {
  return Object.fromEntries([...read(file).matchAll(/from "([^"]+)"/g)].map(match => [match[1], {}]))
}
const labels = { translateCodevalancheSettings: (key: string) => key }

test("plugin picker shows an error beside valid names and never inserts a foreign reference", async () => {
  const file = "app/studio/_components/CodevalancheStudioComposerPluginPicker.tsx"
  const host = createHookHost()
  let answer = { ...base, launch, registry: { ...registry, entries: [entry, { ...entry, id: "bad", name: 7 }] } }
  const { CodevalancheStudioComposerPluginPicker: Picker } = loadWholeModule(file, {
    ...mocks(file), react: host.react,
    "../../../lib/desktop/plugins/index.ts": readers,
    "../../../lib/generated/contracts/workspace-routes/plugin-operations.ts": operations,
    "@/lib/client-runtime/codevalancheRouteRequest": { requestCodevalancheRoute: async () => Response.json(answer) },
    "@/lib/desktop/plugins/index.ts": { CODEVALANCHE_DESKTOP_PLUGIN_HARNESS_LABELS: { codex: "Codex" } },
    "@/lib/localization/codevalancheSettingsLocalization.ts": labels,
    "@/components/ui/button": { Button: "button" },
  })
  const inserted: string[] = []
  const render = (workspaceId: string) => [...nodes(host.render(() => Picker({
    workspaceId, harness: "codex", close() {}, onSelect: (text: string) => inserted.push(text),
  })))]
  try {
    render("one")
    await settle()
    const rows = render("one")
    assert.ok(rows.some(row => row.props.role === "alert"))
    rows.find(row => row.type === "button" && row.props.children?.props?.children === "Alpha").props.onClick()
    assert.deepEqual(inserted, ["@Alpha "])
    render("two")
    await settle()
    assert.ok(render("two").some(row => row.props.role === "alert"))
    assert.ok(!render("two").some(row => row.props.children?.props?.children === "Alpha"))
  } finally { host.dispose() }
})

test("plugin settings retain confirmed rows on failure and recover with the next complete read", async () => {
  const file = "app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx"
  const host = createHookHost()
  let answer: unknown = { ...base, registry: { ...registry, entries: [entry, { ...entry, id: "bad", enabled: 4 }] } }
  const fetchImpl = async () => Response.json(answer)
  const { CodevalancheDesktopSettingsPluginsSection: Section } = loadWholeModule(file, {
    ...mocks(file), react: { ...host.react, useId: () => "fixture" },
    "../../../../lib/desktop/plugins/index.ts": readers,
    "../../../../lib/generated/contracts/workspace-routes/plugin-operations.ts": operations,
    "../../../../lib/generated/contracts/workspace-routes/index.ts": { codevalancheRoutePath: () => "/fixture" },
    "@/lib/desktop/plugins/index.ts": { CODEVALANCHE_DESKTOP_PLUGIN_HARNESS_LABELS: { codex: "Codex" } },
    "@/lib/localization/codevalancheSettingsLocalization.ts": labels,
    "@/lib/localization/codevalancheSettingsLocaleKeys.ts": { asCodevalancheSettingsTranslationKey: (key: string) => key },
    "./codevalancheDesktopPluginsSectionModel.ts": model,
  })
  const render = () => [...nodes(host.render(() => Section({ workspaceId: "one", fetchImpl })))]
  const list = () => render().find(row => row.props.testId === "codevalanche-plugins-installed").props
  try {
    render()
    await settle()
    render().find(row => row.props.onValueChange && row.props.options?.some((item: any) => item.value === "mcps")).props.onValueChange("mcps")
    assert.deepEqual(list().rows.map((row: any) => row.name), ["Alpha"])
    const retry = () => render().find(row => row.props["data-testid"] === "codevalanche-plugins-retry").props.onClick()
    assert.equal(render().find(row => row.type === "fieldset").props.disabled, true)
    answer = base
    retry()
    await settle()
    assert.equal(render().find(row => row.type === "fieldset").props.disabled, false)
    answer = { ...base, workspaceId: "other" }
    list().onRefresh()
    await settle()
    assert.equal(render().find(row => row.type === "fieldset").props.disabled, true)
    assert.deepEqual(list().rows.map((row: any) => row.name), ["Alpha"])
  } finally { host.dispose() }
})
