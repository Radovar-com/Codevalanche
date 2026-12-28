import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { renderGitPreferences } from "../../scripts/contracts/generate-git-reads.mjs"
import { GitSettings } from "../../lib/generated/contracts/workspace-routes/git-reads.ts"
import { gitPrefixUtf16, gitInstructionsUtf16 } from "../../lib/generated/contracts/workspace-routes/git-preferences.ts"
import { createDefaultCodevalancheDesktopGitSettings } from "../../lib/desktop/settings/terminalAndSourceControlSettings.ts"
import { readEffectiveGitSettings, readWorkspaceGitSettings } from "../../lib/codevalanche/workspace/git/readGitPreferences.ts"

const app = createDefaultCodevalancheDesktopGitSettings()
const read = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8").replaceAll("\r", "")
const reply = (overrides = {}) => ({ ok: true, settings: { app, overrides, effective: { ...app, ...overrides },
  sources: Object.fromEntries(Object.keys(app).map(key => [key, Object.hasOwn(overrides, key) ? "workspace" : "app"])) } })

test("Git settings and their defaults and units are projected from Rust", () => {
  const snapshot = renderGitPreferences(read)
  assert.equal(snapshot, read("lib/generated/contracts/workspace-routes/git-preferences.ts"))
  for (const [before, after] of [['"branchPrefix":""', '"branchPrefix":"work/"'], ["take(4000)", "take(4)"],
    ["s.encode_utf16().count() > 64", "s.encode_utf16().count() > 63"], ['"rebase"', '"other"']]) {
    const changed = file => read(file).replaceAll(before, after)
    if (before.startsWith("take") || before.startsWith("s.encode")) {
      assert.throws(() => renderGitPreferences(changed), /normalization/u)
      const limit = before.startsWith("take") ? "4000" : "64"
      assert.notEqual(renderGitPreferences(file => file.endsWith("git/overrides.rs") ? read(file).replaceAll(limit, "37") : read(file)), snapshot)
    } else assert.notEqual(renderGitPreferences(changed), snapshot, before)
  }
  for (const before of ['json!("workspace")', 'json!("app")', '"effective":effective', '"git_settings"', 'Some("settings")',
    'with_overrides(app, overrides)}', "v.is_null()", 'merged.remove(k)', 'String::from_utf16_lossy']) {
    assert.throws(() => renderGitPreferences(file => read(file).replaceAll(before, "changed")), /Git read/u, before)
  }
})

test("a workspace Git receipt must confirm all nine sources and the changed field", () => {
  const body = reply({ branchPrefix: "team/" })
  const patch = { key: "branchPrefix", value: "team/" }
  assert.deepEqual(readWorkspaceGitSettings(body, true, patch), body.settings)
  assert.equal(readWorkspaceGitSettings(body, false, patch), null)
  for (const change of [{ value: "old/" }, { value: null }, { key: "autoMergeWhenReady", value: true }]) {
    assert.equal(readWorkspaceGitSettings(body, true, { ...patch, ...change }), null)
  }
  const reset = reply()
  assert.deepEqual(readWorkspaceGitSettings(reset, true, { ...patch, value: null }), reset.settings)
  for (const key of Object.keys(app)) {
    const changed = structuredClone(body)
    changed.settings.sources[key] = key === "branchPrefix" ? "app" : "workspace"
    assert.equal(readWorkspaceGitSettings(changed, true), null, key)
    const absent = structuredClone(body)
    delete absent.settings.effective[key]
    assert.equal(readWorkspaceGitSettings(absent, true), null, key)
  }
  for (const invalid of [{ ok: false }, { error: "bad" }, { ok: 1 }]) {
    assert.equal(readWorkspaceGitSettings({ ...body, ...invalid }, true), null)
  }
})

test("read-only Git clients keep older partial effective settings without guessing absent values", () => {
  const partial = { settings: { effective: { watchAndFixPullRequests: true } } }
  assert.deepEqual(readEffectiveGitSettings(partial, true), partial.settings.effective)
  assert.equal(readEffectiveGitSettings(partial, false), null)
  assert.equal(readWorkspaceGitSettings(partial, true), null)
  for (const change of [{ pullRequestMergeMethod: "push" }, { createDraftPullRequests: "yes" }, { branchPrefix: "bad.." },
    { watchInstructions: "a\0b" }, { branchPrefix: "🚀".repeat(33) }, { watchInstructions: "🚀".repeat(2001) }]) {
    assert.equal(readEffectiveGitSettings(reply(change), true), null)
    assert.equal(readWorkspaceGitSettings(reply(change), true), null)
  }
  const settings = { branchPrefix: "🚀".repeat(32), watchInstructions: "🚀".repeat(2000) }
  assert.deepEqual(readEffectiveGitSettings(reply(settings), true), { ...app, ...settings })
  const inconsistent = reply({ branchPrefix: "work/" })
  inconsistent.settings.effective.branchPrefix = "other/"
  assert.equal(readEffectiveGitSettings(inconsistent, true), null)
})

test("workspace Git changes confirm the value after native normalization", () => {
  const cases = [
    ["branchPrefix", "  team/ ", "team/"],
    ["watchInstructions", "a\0b", "ab"],
    ["commitInstructions", "x".repeat(3999) + "🚀", "x".repeat(3999) + "�"],
    ["pullRequestMergeMethod", "rebase", "rebase"],
    ["forcePushWithLease", true, true],
  ]
  for (const [key, value, actual] of cases) {
    const body = reply({ [key]: actual })
    assert.deepEqual(readWorkspaceGitSettings(body, true, { key, value }), body.settings)
    assert.equal(readWorkspaceGitSettings(reply(), true, { key, value }), null)
  }
})

test("all workspace Git settings reads and the write use the checked contract", () => {
  for (const name of ["CodevalancheStudioActivityGitSection", "CodevalancheStudioGitPullRequestsPanel", "CodevalancheStudioConversationPullRequestBar"]) {
    const source = read("app/studio/_components/" + name + ".tsx")
    assert.match(source, /gitViews\.settings/u)
    assert.match(source, /readEffectiveGitSettings\(await \w+\.json\(\)\.catch\(\(\) => null\), \w+\.ok\)/u)
  }
  const source = read("app/studio/settings/_components/CodevalancheDesktopSettingsTerminalSection.tsx")
  assert.equal(source.match(/readWorkspaceGitSettings\(/gu).length, 2)
  assert.ok(source.includes("response.ok, { key, value }"))
  assert.ok(source.includes("surface: gitSettingsSurface"))
})

test("Git settings trim Rust whitespace but keep U+FEFF in prefixes and literal branch names", async () => {
  const { readGitReviewBranches, readGitConversation } = await import("../../lib/codevalanche/workspace/git/readGitActivity.ts")
  for (const [sent, saved] of [["\u0085topic/\u0085", "topic/"], ["\ufefftopic/", "\ufefftopic/"], ["\u3000topic/\t", "topic/"]]) {
    const body = reply({ branchPrefix: saved })
    assert.deepEqual(readWorkspaceGitSettings(body, true, { key: "branchPrefix", value: sent }), body.settings)
  }
  for (const name of ["\ufefftopic", "\u0085topic", "topic\u00a0"]) {
    const state = { currentBranch: name, defaultBranch: "main", initialized: true }
    assert.equal(readGitReviewBranches({ state }, true)?.currentBranch, name)
    assert.equal(readGitConversation({ state }, true)?.currentBranch, name)
  }
  for (const name of [" topic", "topic ", "a b", "a\u0000b"]) {
    const state = { currentBranch: name, defaultBranch: "main", initialized: true }
    assert.equal(readGitReviewBranches({ state }, true), null)
  }
})

test("changes to the native Git prefix normalizer cannot silently keep the old client", () => {
  for (const fragment of ["let s = s.trim();", 's.contains("..")', 's.ends_with(".lock")', "s.starts_with(['-', '/'])"]) {
    assert.throws(() => renderGitPreferences(file => read(file).replace(fragment, "false")), /prefix normalization/u)
  }
})

for (const key of ["branchPrefix", "watchInstructions", "commitInstructions", "pullRequestInstructions"]) {
  test("the generated Git settings reply bounds " + key + " in UTF-16 units", () => {
    const limit = key === "branchPrefix" ? gitPrefixUtf16 : gitInstructionsUtf16
    const exact = "🚀".repeat(Math.floor(limit / 2)) + "a".repeat(limit % 2)
    for (const [value, valid] of [[exact, true], [exact + "a", false]]) {
      const field = { [key]: value }
      assert.equal(readWorkspaceGitSettings(reply(field), true) !== null, valid)
      assert.equal(readEffectiveGitSettings({ settings: { effective: field } }, true) !== null, valid)
      assert.equal(GitSettings.safeParse({ ...app, ...field }).success, valid)
    }
  })
}
