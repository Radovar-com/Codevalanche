/**
 * Owner, 21 Nov 2026: Antigravity's Gemini models had no logo in the composer
 * model picker, nor in the favorites. A model that runs through an agent app
 * (ACP, OpenCode, Pi) or a driver the registry does not know draws its maker's
 * mark; the source line under it still names the app.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import { getCodevalancheStudioModelBrandDriverId, getCodevalancheStudioModelDriverId } from "../../app/studio/_components/codevalancheStudioModelPickerGroups.ts"

test("Antigravity's models draw their maker's mark", () => {
  for (const provider of ["acp", "dedicated:antigravity", ""]) {
    assert.equal(getCodevalancheStudioModelBrandDriverId({ provider, id: "acp:gemini-4-neon", label: "Gemini 4 Neon" }), "gemini", provider)
    assert.equal(getCodevalancheStudioModelBrandDriverId({ provider, id: "acp:gemini-3.8-flash", label: "Gemini 3.8 Flash" }), "gemini")
    assert.equal(getCodevalancheStudioModelBrandDriverId({ provider, id: "acp:claude-opus-5-5", label: "Claude Opus 5.5" }), "anthropic")
    assert.equal(getCodevalancheStudioModelBrandDriverId({ provider, id: "acp:gpt-oss-120b", label: "GPT-OSS 120B (Medium)" }), "openai")
  }
})

test("a model of a known driver keeps that driver's mark, and routing keeps the real driver", () => {
  assert.equal(getCodevalancheStudioModelBrandDriverId({ provider: "codex", id: "codex:gpt-6-sol", label: "GPT-6-Sol" }), "codex")
  assert.equal(getCodevalancheStudioModelBrandDriverId({ provider: "deepseek", id: "deepseek:flash", label: "DeepSeek Flash" }), "deepseek")
  assert.equal(getCodevalancheStudioModelDriverId({ provider: "acp" }), "acp", "limits and readiness still read the agent's driver")
  assert.equal(getCodevalancheStudioModelBrandDriverId({ provider: "acp", id: "acp:mystery", label: "Mystery" }), "acp", "an unknown family keeps the hosted glyph")
})

test("the picker trigger, its rows, the favorites and project defaults all draw the maker's mark", () => {
  const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")
  const picker = read("app/studio/_components/CodevalancheStudioModelPicker.tsx")
  assert.match(picker, /selectedModelBrandDriverId = input\.selectedModel\s*\?\s*getCodevalancheStudioModelBrandDriverId/u)
  assert.equal(picker.match(/<ProviderOptionLabel[^>]*?provider=\{(?:option \? )?getCodevalancheStudioModelDriverId/gsu), null, "no row draws the routing driver")
  assert.match(read("app/studio/settings/_components/AiProviderModelFavoritesSection.tsx"), /FavoriteCardContent provider=\{option \? getCodevalancheStudioModelBrandDriverId/u)
  assert.match(read("app/studio/settings/_components/CodevalancheFavoriteModelMenu.tsx"), /ProviderOptionLabel provider=\{getCodevalancheStudioModelBrandDriverId/u)
  assert.doesNotMatch(read("app/studio/_components/project-settings/ProjectSettingsAgentDefaults.tsx"), /provider=\{getCodevalancheStudioModelDriverId/u)
  // 1.1.72.17 on Maintainer's PC: "All models" listed Antigravity's own rows (the configured agent) with no mark at all.
  assert.match(read("app/studio/_components/CodevalancheStudioNativeDefaultModelOptions.tsx"),
    /<ProviderOptionLabel provider=\{getCodevalancheStudioModelBrandDriverId\(\{ provider: row\.choice\.driverId, id: row\.modelId, label: row\.modelLabel \}\)\}/u)
  assert.equal(getCodevalancheStudioModelBrandDriverId({ provider: "acp", id: "acp:gemini-4-neon-high", label: "Gemini 4 Neon (High)" }), "gemini")
  assert.equal(getCodevalancheStudioModelBrandDriverId({ provider: "acp", id: undefined, label: "" }), "acp", "Automatic keeps the agent's glyph")
})

test("an Antigravity choice that names no listed row still draws its maker's mark (owner, 22 Nov 2026)", async () => {
  const { getCodevalancheStudioShownModelBrandDriverId: shown } = await import("../../app/studio/_components/codevalancheStudioModelPickerGroups.ts")
  assert.equal(shown({ selectedModel: null, modelId: "acp:gemini-3.8-flash", label: "Gemini 3.8 Flash" }), "gemini")
  assert.equal(shown({ selectedModel: null, choice: { driverId: "acp", modelId: "gemini-3.8-flash" } }), "gemini")
  assert.equal(shown({ selectedModel: null, choice: { driverId: "codex", modelId: "gpt-6-sol" } }), "codex")
  assert.equal(shown({ selectedModel: { provider: "acp", id: "acp:claude-opus-5-5", label: "Claude Opus 5.5" }, modelId: "acp:gemini-3.8-flash" }), "anthropic", "a listed model wins")
  assert.equal(shown({ selectedModel: null, modelId: "", label: "" }), null, "nothing shown, no mark")
  const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8")
  assert.match(read("app/studio/_components/CodevalancheStudioModelPicker.tsx"), /: getCodevalancheStudioShownModelBrandDriverId\(\{ modelId: input\.selectedModelId/u, "the trigger reads the remembered choice")
  assert.match(read("app/studio/_components/CodevalancheStudioChatPanel.tsx"), /selectedChatModelDriverId = getCodevalancheStudioShownModelBrandDriverId/u, "the running row draws the same mark")
  assert.doesNotMatch(read("app/studio/_components/codevalancheStudioAutomationForm.tsx"), /provider=\{getCodevalancheStudioModelDriverId/u, "automations draw the maker's mark")
})
