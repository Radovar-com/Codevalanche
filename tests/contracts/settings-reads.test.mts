import "../_helpers/declareTestRuntime.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { createHookHost, loadWholeModule } from "../_helpers/repair-r13/searchReplaceHookHarness.mts"
import { createCodevalancheDesktopSettingsReadOrder } from "../../lib/desktop/settings/codevalancheDesktopSettingsReadOrder.ts"
import { CODEVALANCHE_VOICE_MODEL_VARIANTS as variants } from "../../lib/codevalanche/voice/codevalancheVoiceModelCatalog.ts"
import { readWorkspaceGitSettings as parseWorkspaceGitSettings } from "../../lib/codevalanche/workspace/git/readGitPreferences.ts"
import { gitReadMethod, gitViews } from "../../lib/generated/contracts/workspace-routes/git-reads.ts"
import { gitSettingsSurface } from "../../lib/generated/contracts/workspace-routes/git-preferences.ts"
import { renderGitPreferences } from "../../scripts/contracts/generate-git-reads.mjs"
import { readVoiceSettings } from "../../lib/generated/contracts/workspace-routes/settings-reads.ts"
import { renderSettingsReads, settingsOutput } from "../../scripts/contracts/generate-settings-reads.mjs"

async function readWorkspaceGitSettings(response: Response, change?: Parameters<typeof parseWorkspaceGitSettings>[2]) {
  return parseWorkspaceGitSettings(await response.json().catch(() => null), response.ok, change)
}

const read = (file: string) => readFileSync(file, "utf8").replaceAll("\r", "")
const prefix = "app/studio/settings/_components/CodevalancheDesktopSettings"
const app = {
  branchPrefix: "", pullRequestMergeMethod: "merge", forcePushWithLease: false, createDraftPullRequests: true,
  watchAndFixPullRequests: false, autoMergeWhenReady: false, watchInstructions: "", commitInstructions: "", pullRequestInstructions: "",
}
const git = (overrides: Partial<typeof app> = { branchPrefix: "team/" }) => ({
  ok: true, settings: { app, effective: { ...app, ...overrides }, overrides,
    sources: Object.fromEntries(Object.keys(app).map(key => [key, Object.hasOwn(overrides, key) ? "workspace" : "app"])) },
})
const installed = { modelId: variants[0]!.id, sizeBytes: variants[0]!.sizeBytes, installedAt: "2026-01-01T00:00:00Z" }
const job = { modelId: variants[1]!.id, phase: "downloading", receivedBytes: 4, totalBytes: 10,
  percent: 40, bytesPerSecond: null, etaSeconds: null, error: null, resumable: false }
const status = { ok: true, variants, installed: [installed], jobs: [job], activeModelId: null, available: false,
  engineKind: null, engineLabel: null, unavailableReason: null, providerRouteAvailable: false }
const voice = "desktop/native/rust/codevalanche-conversations/src/voice/"
const project = "desktop/native/rust/codevalanche-projects/src/"

test("settings screens use the generated readers on both GET and POST", () => {
  for (const [section, reader] of [["Terminal", "readWorkspaceGitSettings"], ["Voice", "readVoiceSettings"]] as const) {
    const source = read(prefix + section + "Section.tsx")
    assert.equal(source.split(reader + (section === "Voice" ? "(response" : "(await response.json()")).length - 1, 2)
    assert.doesNotMatch(source, /WorkspaceGitSettingsResponse|CodevalancheVoiceEngineResponse|hasVoiceEngineStatus/)
  }
})

test("settings Git checks owner source consistency and the exact edit or reset receipt", async () => {
  assert.deepEqual(await readWorkspaceGitSettings(Response.json(git())), git().settings)
  for (const mismatch of [{ app: null }, { effective: app }, { sources: {} }, { overrides: { branchPrefix: "other/" } },
    { sources: { ...git().settings.sources, branchPrefix: "app" } }]) {
    assert.equal(await readWorkspaceGitSettings(Response.json({ ok: true, settings: { ...git().settings, ...mismatch } })), null)
  }
  for (const value of ["other/", null]) {
    const expected = { key: "branchPrefix" as const, value }
    assert.equal(await readWorkspaceGitSettings(Response.json(git()), expected), null)
    const saved = git(value ? { branchPrefix: value } : {})
    assert.deepEqual(await readWorkspaceGitSettings(Response.json(saved), expected), saved.settings)
  }
})

test("settings Git follows Rust UTF-16 limits and rejects a different merge method", async () => {
  for (const [field, size] of [["branchPrefix", 64], ["watchInstructions", 4000]] as const) {
    const exact = "😀".repeat(size / 2)
    assert.ok(await readWorkspaceGitSettings(Response.json(git({ [field]: exact }))))
    assert.equal(await readWorkspaceGitSettings(Response.json(git({ [field]: exact + "x" }))), null)
  }
  assert.equal(await readWorkspaceGitSettings(Response.json(git({ pullRequestMergeMethod: "fast" }))), null)
})

test("settings Git card keeps the last good read and blocks edits until recovery", async () => {
  const file = prefix + "TerminalSection.tsx"
  const specifiers = [...read(file).matchAll(/from "([^"]+)"/g)].map(match => match[1]!)
  const host = createHookHost()
  let refresh!: () => Promise<void>
  let writes = 0
  let reply = git()
  const card = loadWholeModule(file, {
    ...Object.fromEntries(specifiers.map(name => [name, {}])),
    react: host.react,
    "@/lib/desktop/settings/codevalancheDesktopSettingsReadOrder": { createCodevalancheDesktopSettingsReadOrder },
    "@/lib/localization/codevalancheSettingsLocalization": { translateCodevalancheSettings: (key: string) => key },
    "../../_components/useCodevalancheWorkspaceGitSettingsRefresh.ts": {
      useCodevalancheWorkspaceGitSettingsRefresh: (_: string, load: typeof refresh) => { refresh = load },
    },
    "../../../../lib/generated/contracts/workspace-routes/index.ts": { codevalancheRoutePath: () => "/fixture" },
    "../../../../lib/codevalanche/workspace/git/readGitPreferences.ts": { readWorkspaceGitSettings: parseWorkspaceGitSettings },
    "../../../../lib/generated/contracts/workspace-routes/git-reads.ts": { gitReadMethod, gitViews },
    "../../../../lib/generated/contracts/workspace-routes/git-preferences.ts": { gitSettingsSurface },
    "./codevalancheSettingsErrors.ts": { CodevalancheSettingsError: Error },
    "@/lib/client-runtime/codevalancheRouteRequest": { requestCodevalancheRoute: async (_: string, init: RequestInit) => {
      if (init.method === "POST") writes++
      return Response.json(reply)
    } },
  }).CodevalancheDesktopSettingsWorkspaceGitCard
  const view = () => host.render(() => card({ workspaceId: "w", workspaceName: "Demo", disabled: false }))
  const row = () => view().props.children.at(-1).props.children[0].props
  try {
    view()
    await refresh()
    assert.equal(row().value, "team/")
    reply = git()
    reply.settings.sources = {}
    await refresh()
    assert.equal(row().value, "team/")
    assert.equal(row().disabled, true)
    row().onChange("ignored")
    assert.equal(writes, 0)
    reply = git({ branchPrefix: "back/" })
    await refresh()
    assert.equal(row().disabled, false)
    assert.equal(row().value, "back/")
  } finally { host.dispose() }
})

test("settings voice catalog matches Rust and reads old status without later optional fields", async () => {
  assert.deepEqual(variants, JSON.parse(read(voice + "catalog.json")).variants)
  assert.deepEqual((await readVoiceSettings(Response.json({ ...status, future: true }))).status, status)
  const enriched = { ...status, destination: "local", localEngineResidency: "installed-stopped",
    cloudKeys: { groq: false, openai: false }, localEngine: { available: false, label: null, reason: null } }
  assert.deepEqual((await readVoiceSettings(Response.json(enriched))).status, enriched)
})

test("settings voice rejects a partial catalog or a broken job instead of reporting success", async () => {
  for (const broken of [
    { error: "busy" }, { error: true }, { variants: [variants[0], variants[0]] },
    { variants: [...variants, { ...variants[0], sizeBytes: -1 }] },
    { variants: [{ ...variants[0], digestStatus: "ok" }] }, { installed: [{ ...installed, modelId: 7 }] },
    { jobs: [{ ...job, phase: "unknown" }] }, { jobs: [{ ...job, percent: 101 }] },
    { jobs: [{ ...job, etaSeconds: "ten" }] }, { jobs: null }, { available: null },
    { cloudKeys: { groq: true } }, { localEngineResidency: "gone" },
  ]) assert.equal((await readVoiceSettings(Response.json({ ...status, ...broken }))).status, null)
  const failed = await readVoiceSettings(Response.json({ ok: false, error: "busy", reason: "engine-busy" }, { status: 409 }))
  assert.deepEqual(failed, { status: null, ok: false, error: "busy", reason: "engine-busy" })
})

test("settings readers refuse non-2xx, malformed JSON and interrupted bodies", async () => {
  for (const body of [git(), status]) {
    const interrupted = () => new Response(new ReadableStream({ start(controller) { controller.error(new DOMException("late", "TimeoutError")) } }))
    for (const reply of [() => Response.json(body, { status: 503 }), () => new Response("{"), interrupted]) {
      assert.equal(await readWorkspaceGitSettings(reply()), null)
      assert.equal((await readVoiceSettings(reply())).status, null)
    }
  }
})

test("settings generator detects unilateral Rust changes to fields, limits and projections", () => {
  const current = renderSettingsReads(read)
  assert.equal(read(settingsOutput), current)
  const mutate = (source: string, before: string, after: string) => (source.startsWith(project) ? renderGitPreferences : renderSettingsReads)((file: string) =>
    file === source ? read(file).replaceAll(before, after) : read(file))
  assert.notEqual(mutate(voice + "catalog.rs", "pub size_bytes: u64", "pub byte_size: u64"), current)
  assert.notEqual(mutate(voice + "model_store.rs", "pub installed_at: String", "pub installed_on: String"), current)
  assert.throws(() => mutate(voice + "engine.rs", '"variants":self.inner.config.variants', '"models":self.inner.config.variants'), /voice status/)
  assert.throws(() => mutate(voice + "engine_jobs.rs", '"phase":j.phase', '"state":j.phase'), /job phase/)
  assert.throws(() => mutate(project + "git/overrides.rs", ".take(4000)", ".take(3999)"), /normalization/)
  assert.throws(() => mutate(project + "git_settings.rs", '"effective":effective', '"values":effective'), /Git settings projections/)
})

test("mixed voice inventories expose only validated installations outside the actionable status", async () => {
  const item = { id: "voice-a", label: "A", summary: "sample", repo: "local", file: "a", sizeBytes: 12, approximateSizeLabel: "12",
    sha256: null, digestStatus: "uncaptured", languageNotes: "", speedNote: "", recommended: false }
  const known = { modelId: item.id, sizeBytes: 12, installedAt: "2000-01-01T00:00:00Z" }
  const clean = { ...status, variants: [item], installed: [known], jobs: [] }
  for (const extra of [
    {}, { variants: [item, { ...item, id: "voice-b", sizeBytes: -1 }] },
    { jobs: [{ modelId: "voice-b", phase: "future" }] }, { installed: [known, { ...known, modelId: 7 }] },
  ]) {
    const result = await readVoiceSettings(Response.json({ ...clean, ...extra }))
    if (Object.keys(extra).length) assert.equal(result.status, null)
    else assert.equal(result.partial, undefined)
    assert.deepEqual((result.status ?? result.partial)?.installed, [known])
  }
  const broken = { ...clean, jobs: [null] }
  for (const response of [
    Response.json(broken, { status: 503 }), Response.json({ ...broken, ok: false }),
    Response.json({ ...broken, error: "busy" }), Response.json({ ...broken, available: null }),
    Response.json({ ...broken, installed: [known, known] }), Response.json({ ...broken, installed: [{ ...known, modelId: "../bad" }] }),
  ]) {
    const result = await readVoiceSettings(response)
    assert.equal(result.status, null)
    assert.equal(result.partial, undefined)
  }
  const ambiguous = await readVoiceSettings(Response.json({ ...broken, variants: [item, { ...item, label: "Wrong" }] }))
  assert.deepEqual(ambiguous.partial, { installed: [known], variants: [] })
})

test("voice status and preview reject contradictory envelopes and duplicate installations", async () => {
  for (const extra of [{ reason: "action-failed" }, { code: "operation_failed" }, { errorInfo: {} }, { error: "failed" }]) {
    const reply = await readVoiceSettings(Response.json({ ...status, ...extra }))
    assert.equal(reply.status, null)
    assert.equal(reply.partial, undefined)
    assert.equal(reply.ok, false)
  }
  const neighbor = { ...installed, modelId: variants[1]!.id }
  for (const other of [installed, { ...installed, sizeBytes: installed.sizeBytes + 1 }, { modelId: installed.modelId }]) {
    const alone = await readVoiceSettings(Response.json({ ...status, installed: [installed, other] }))
    assert.equal(alone.status, null)
    assert.equal(alone.partial, undefined)
    for (const rows of [[installed, other, neighbor], [neighbor, other, installed]]) {
      const result = await readVoiceSettings(Response.json({ ...status, installed: rows }))
      assert.equal(result.status, null)
      assert.deepEqual(result.partial?.installed, [neighbor])
      assert.deepEqual(result.partial?.variants.map(row => row.id), [neighbor.modelId])
    }
  }
})

test("voice receipts enforce native size and time while retaining unrelated installations", async () => {
  const valid = { ...installed, installedAt: "2024-02-29T10:11:12.123456789+02:00" }
  const other = { ...installed, modelId: variants[1]!.id }
  assert.ok((await readVoiceSettings(Response.json({ ...status, installed: [valid] }))).status)
  for (const bad of [{ sizeBytes: 0 }, { sizeBytes: Number.MAX_SAFE_INTEGER + 1 },
    { installedAt: "not-a-date" }, { installedAt: "2026-02-29T00:00:00Z" }, { modelId: "../bad" }]) {
    const result = await readVoiceSettings(Response.json({ ...status, installed: [valid, { ...other, ...bad }] }))
    assert.equal(result.status, null)
    assert.deepEqual(result.partial?.installed, [valid])
  }
  const broken = await readVoiceSettings(Response.json({ ...status, variants: [variants[0], { id: installed.modelId }] }))
  assert.deepEqual(broken.partial, { installed: [installed], variants: [] })
  const store = voice + "model_store.rs"
  const mutate = (before: string, after: string) => renderSettingsReads((file: string) =>
    file === store ? read(file).replace(before, after) : read(file))
  assert.throws(() => mutate("receipt.size_bytes == 0", "receipt.size_bytes == 1"), /voice installation/u)
  assert.throws(() => mutate("parse_from_rfc3339(&receipt.installed_at)", "parse_from_rfc2822(&receipt.installed_at)"), /voice installation/u)
})
