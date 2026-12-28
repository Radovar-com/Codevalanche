/**
 * Sentences that stayed English in every interface language: the usage limit
 * banner and notices, an answer row of a run that ended with no answer, and
 * the descriptions of the built-in plugins.
 */
import assert from "node:assert/strict"
import test, { mock } from "node:test"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"
import { loadCodevalancheLocaleBundle } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import { localizeCodevalancheRunStatusBody } from "../../lib/localization/codevalancheRunStatusCopy.ts"
import { buildCodevalancheDesktopPluginsRows, type CodevalancheDesktopPluginsSnapshot } from "../../app/studio/settings/_components/codevalancheDesktopPluginsSectionModel.ts"

await Promise.all(CODEVALANCHE_UI_LOCALE_TAGS.map(loadCodevalancheLocaleBundle))
const english = createCodevalancheTranslator("en")
const others = CODEVALANCHE_UI_LOCALE_TAGS.filter(tag => tag !== "en").map(createCodevalancheTranslator)

let current = english
const localization = "../../lib/localization/"
const runtime = import.meta.resolve(`${localization}codevalancheLocalizationRuntime.ts`)
const real = await import(runtime)
mock.module(runtime, { namedExports: {
  ...real,
  getCodevalancheLocalizationSnapshot: () => ({ ...real.getCodevalancheLocalizationServerSnapshot(), translator: current }),
  getCodevalancheLocalizationServerSnapshot: () => ({ ...real.getCodevalancheLocalizationServerSnapshot(), translator: current }),
} })
const containers = "../../app/studio/_components/containers/"
const { deriveCodevalancheStudioUsageLimitWarning } = await import(`${containers}codevalancheDesktopUsageLimitWarning.ts`)
const { deriveCodevalancheDesktopRateLimitNotice } = await import(`${containers}codevalancheDesktopRateLimitNotice.ts`)
const { buildCodevalancheDesktopRateLimitConversationNotice } = await import(`${containers}codevalancheDesktopRateLimitConversationNotice.ts`)

const NOW = Date.UTC(2026, 11, 23, 10)
const RESET = NOW / 1000 + 3 * 24 * 3600
const ENGLISH = /\b(?:the|reached|approaching|close|resets|until|used|working|runs?|before|answer)\b/iu
/** Words that a language really borrows from English: Dutch and Filipino say "run", Filipino says "address". */
const BORROWED: Record<string, RegExp> = { fil: /\b(?:runs?|address)\b/giu, nl: /\bruns?\b/giu }
const ownWords = (translator: typeof english, text: string) => BORROWED[translator.locale] ? text.replace(BORROWED[translator.locale]!, "") : text

const banner = (translator: typeof english, status: string, rateLimitType: string | null, provider = "anthropic-cli") =>
  deriveCodevalancheStudioUsageLimitWarning({
    selectedModelId: provider === "codex" ? "codex:gpt-6-luna" : "anthropic-cli:claude-sonnet-5-6", dismissedWindowKeys: [], nowMs: NOW, translator,
    providers: { [provider]: { fiveHourStatus: status, fiveHourResetsAt: RESET, rateLimitType, rateLimitObservedAt: NOW } },
  })

test("the usage limit banner keeps its English and is read in the reader's language", () => {
  const windows: [string | null, string][] = [[null, "usage"], ["five_hour", "5-hour"], ["weekly", "weekly"], ["seven_day_opus", "seven day opus"]]
  for (const [type, name] of windows) {
    const reached = banner(english, "rejected", type), near = banner(english, "allowed_warning", type)
    assert.ok(reached && near)
    assert.equal(reached.title, `${reached.providerLabel} ${name} limit reached`)
    assert.equal(reached.detail, "Runs pause and resume automatically.")
    assert.equal(near.title, `Approaching ${near.providerLabel} ${name} limit`)
    for (const translator of others) for (const [status, source] of [["rejected", reached], ["allowed_warning", near]] as const) {
      const shown = banner(translator, status, type)!
      for (const text of [shown.title, shown.detail].filter(text => text !== null)) assert.doesNotMatch(ownWords(translator, text), ENGLISH, `${translator.locale}: ${text}`)
      assert.notEqual(shown.title, source.title)
      assert.ok(shown.title.includes(source.providerLabel), `${translator.locale}: ${shown.title}`)
    }
  }
})

test("the notice of a close limit follows the interface language, in a toast and in the conversation", () => {
  const toast = () => deriveCodevalancheDesktopRateLimitNotice({
    providerLabel: "Claude Code", previousStatus: "allowed", nextStatus: "allowed_warning", resetsAtUnixSeconds: RESET, rateLimitType: "weekly", freshness: "current", nowMs: NOW,
  })!.message
  const entry = () => buildCodevalancheDesktopRateLimitConversationNotice({
    providerId: "anthropic-cli", modelId: "anthropic-cli:claude-sonnet-5-6", kind: "approaching", status: "allowed_warning",
    resetAtIso: null, resetsAtUnixSeconds: RESET, rateLimitType: "weekly", observedAtMs: NOW, nowMs: NOW,
  })!
  current = english
  assert.match(toast(), /^Approaching the Claude Code subscription limit \(weekly limit\)\. Resets 2026-\d\d-\d\d \d\d:\d\d\. You can keep working; Codevalanche only pauses if the limit is actually reached\.$/u)
  const stored = entry()
  assert.equal(stored.statusLabel, "Approaching usage limit")
  assert.deepEqual(stored.body.split("\n"), [
    `${stored.providerLabel} is close to its weekly limit.`, `Resets at ${new Date(RESET * 1000).toISOString()}.`,
    "You can keep working. Codevalanche only pauses if the limit is actually reached.",
  ])
  for (const translator of others) {
    current = translator
    assert.equal(entry().body, stored.body, "the stored bytes do not depend on the language")
    for (const text of [toast(), entry().statusLabel, localizeCodevalancheRunStatusBody(stored.body, translator)]) {
      assert.doesNotMatch(ownWords(translator, text), ENGLISH, `${translator.locale}: ${text}`)
      assert.doesNotMatch(text, /[{}]/u)
    }
  }
  current = english
})

test("a run that ended with no answer says so in the reader's language", async () => {
  const runtimeSource = path.join(import.meta.dirname, "..", "..", "desktop/native/rust/codevalanche-agent-runtime/src/runtime")
  const rust = await readFile(path.join(runtimeSource, "transcript.rs"), "utf8") + await readFile(path.join(runtimeSource, "abandoned_settlement.rs"), "utf8")
  const sentences = [...rust.matchAll(/"([^"]+ before (?:it|the run) produced an answer\.)"/gu)].map(match => match[1]!)
  assert.equal(new Set(sentences).size, 4)
  for (const sentence of sentences) {
    assert.equal(localizeCodevalancheRunStatusBody(sentence, english), sentence)
    for (const translator of others) assert.doesNotMatch(ownWords(translator, localizeCodevalancheRunStatusBody(sentence, translator)), ENGLISH, `${translator.locale}: ${sentence}`)
  }
})

test("a built-in plugin is described from the translated catalog", () => {
  // The two rows the engine always lists (ai-connections services/registry.rs, `defaults`).
  const entries = [["computer-use", "Computer Use", "Codevalanche's own screen and input control."], ["browser", "Browser", "Open pages in the built-in browser."]].map(([id, name, description]) => ({
    id: `builtin:${id}`, kind: "builtin", name, nativeKey: null, description, origin: "codevalanche", sourceLabel: "Codevalanche", catalogId: id, iconId: id,
    enabled: true, harnessManaged: true, harnesses: ["codevalanche", "claude-code", "codex"], mcp: null, pluginDir: null, builtinToolNames: [],
  }))
  const catalog = entries.map(entry => ({
    id: entry.catalogId, name: entry.name, kind: "builtin", descriptionKey: `described:${entry.catalogId}`, matchedEntryIds: [entry.id], installKind: "builtin",
  }))
  const snapshot = { registry: { entries }, catalog } as unknown as CodevalancheDesktopPluginsSnapshot
  const rows = (["plugins", "skills", "mcps", "apps"] as const).flatMap(tab =>
    buildCodevalancheDesktopPluginsRows({ snapshot, tab: tab as never, query: "", describeCatalog: key => key }).installed)
  assert.ok(rows.length >= entries.length)
  for (const row of rows) assert.equal(row.description, `described:${row.entry?.catalogId}`)
})

test("an address the browser cannot open is refused in the reader's language", async () => {
  const source = await readFile(path.join(import.meta.dirname, "..", "..", "app/studio/_components/useCodevalancheStudioBrowserNavigation.ts"), "utf8")
  assert.match(source, /!isCodevalancheStudioHttpBrowserUrl\(targetUrl\)\) \{\s*input\.setBrowserNotice\(studioT\("studio\.browser\.nativeUrlDenied"\)\)/u)
  for (const translator of others) assert.doesNotMatch(ownWords(translator, translator.t("studio.browser.nativeUrlDenied")), /\b(?:address|cannot|again)\b/iu, translator.locale)
})
