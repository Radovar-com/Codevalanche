/**
 * Sentences that used to be glued together from fragments, drawn by the real
 * components in every interface language: the API key warning, the Settings
 * loading label, the stopped dictation, search and replace, and the default
 * branch question.
 */
import assert from "node:assert/strict"
import test from "node:test"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { build } from "esbuild"
import { chromium } from "@playwright/test"

const repo = path.join(import.meta.dirname, "..", "..")

const localization = `
import { CODEVALANCHE_UI_LOCALE_TAGS } from "@/lib/localization/codevalancheLocaleCatalog.ts"
import { createCodevalancheTranslator } from "@/lib/localization/codevalancheLocaleMessages.ts"
import { loadCodevalancheLocaleBundle } from "@/lib/localization/codevalancheLocaleBundleRegistry.ts"
export const locales = CODEVALANCHE_UI_LOCALE_TAGS
export const loadAll = () => Promise.all(locales.map(loadCodevalancheLocaleBundle))
let translator = createCodevalancheTranslator("en")
export const useLocale = locale => { translator = createCodevalancheTranslator(locale) }
export const t = (key, values) => translator.t(key, values)
`

const entry = `
import React, { createElement as h } from "react"
import { createRoot } from "react-dom/client"
import { flushSync } from "react-dom"
import { loadAll, locales, t, useLocale } from "test-localization"
import { ApiKeyRow } from "@/app/studio/settings/_components/ApiKeysSection"
import { CodevalancheDesktopSettingsSectionLoading } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsPanel"
import { CodevalancheStudioSearchReplacePreview } from "@/app/studio/_components/CodevalancheStudioSearchReplacePreview"
import { CodevalancheStudioSearchReplacePanel } from "@/app/studio/_components/CodevalancheStudioSearchReplacePanel"
import { CodevalancheDefaultBranchQuestion } from "@/app/studio/_components/CodevalancheStudioActivityGitSection"
import { describeCodevalancheVoiceRecordingStopped } from "@/app/studio/_components/codevalancheComposerVoiceModel.ts"
import { createInitialCodevalancheStudioSearchReplaceState } from "@/app/studio/_components/codevalancheStudioSearchReplaceModel"

const paths = ["src/one.ts", "src/two.ts"]
const plan = { query: "old", replacement: "new", matchCount: 7, fileCount: 1, totalByteDelta: 0,
  refusals: [{ path: "src/locked.ts", code: "protected_path" }],
  files: [{ path: "src/one.ts", matchCount: 7, byteDelta: 0, hunksTruncated: true, hunks: [{ lineNumber: 3, before: "old", after: "new" }] }] }
const report = { query: "old", matchCount: 7, fileCount: 1, files: [], skippedFiles: [], truncated: false }
const controller = applied => ({
  state: { ...createInitialCodevalancheStudioSearchReplaceState(), status: applied ? "applied" : "preview", report, plan: applied ? null : plan,
    applied: applied ? { changedPaths: paths, matchCount: 7, fileCount: 2 } : null, undoDivergedPaths: applied ? paths : [] },
  selectedMatchCount: 5, dispatch() {}, onApplyReplacement() {}, onUndoReplacement() {}, onSearch() {}, onPreviewReplacement() {}, onOpenMatch() {},
})
const draw = element => {
  const host = document.body.appendChild(document.createElement("div"))
  const root = createRoot(host)
  flushSync(() => root.render(element))
  return { host, done() { const text = host.textContent; root.unmount(); host.remove(); return text } }
}
window.read = async () => {
  await loadAll()
  return locales.map(locale => {
    useLocale(locale)
    const key = draw(h(ApiKeyRow, { provider: { providerId: "openai", label: "OpenAI", envVar: "OPENAI_API_KEY", keyHintPrefix: "sk-" }, configuredRef: null, onChanged: async () => {} }))
    const input = key.host.querySelector("input")
    flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "wrong")
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    const loading = draw(h(CodevalancheDesktopSettingsSectionLoading, { label: "Git" }))
    const labels = [...loading.host.querySelectorAll("[aria-label]")].map(node => node.getAttribute("aria-label")).join("|") + "|" + loading.host.textContent
    loading.done()
    const files = t("studio.count.files", { count: 2 }), matches = t("studio.search.matchCount", { count: 5 })
    return {
      locale, key: key.done(), loading: labels,
      preview: draw(h(CodevalancheStudioSearchReplacePreview, { controller: controller(false) })).done(),
      panel: draw(h(CodevalancheStudioSearchReplacePanel, { controller: controller(true) })).done(),
      branch: draw(h(CodevalancheDefaultBranchQuestion, { branch: "main" })).done(),
      stopped: ["checking", "insecure", "noMicrophoneAccess", "noAudioProcessing", "noProject"]
        .map(reason => t("studio.voice.disabled." + reason))
        // A reason that is already a sentence brings its language's own full stop.
        .flatMap(reason => [reason, reason + ({ hi: "।", ja: "。", "zh-Hans": "。", "zh-Hant": "。" }[locale] ?? ".")])
        .map(describeCodevalancheVoiceRecordingStopped),
      expected: {
        key: t("settings.providers.keyHintMismatch", { provider: "OpenAI", prefix: "sk-" }),
        loading: t("settings.navigation.loadingSection", { section: "Git" }),
        preview: [t("studio.search.replaceHeading", { query: "old", replacement: "new" }), t("studio.search.selectedAndLeftOut", { matches, count: 2 }),
          t("studio.search.cannotReplaceFiles", { files: t("studio.count.files", { count: 1 }) }), t("studio.search.showingFirstChanges", { shown: 1, total: 7 })],
        panel: [t("studio.search.changedFiles", { files }), t("studio.search.undoRefused", { paths: paths.join(", ") }), t("studio.search.selectedCount", { matches })],
        branch: t("studio.git.defaultBranchConfirm", { branch: "main" }),
      },
    }
  })
}
`

type Row = {
  locale: string; key: string; loading: string; preview: string; panel: string; branch: string; stopped: string[]
  expected: { key: string; loading: string; preview: string[]; panel: string[]; branch: string }
}

async function readEveryLanguage(t: { after: (fn: () => Promise<void>) => void }): Promise<Row[]> {
  const bundle = await build({
    stdin: { contents: entry, resolveDir: repo, loader: "tsx" }, bundle: true, loader: { ".css": "empty", ".module.css": "empty" }, charset: "utf8", write: false, format: "iife", jsx: "automatic", logLevel: "error",
    banner: { js: 'globalThis.process ??= { env: { NODE_ENV: "production" } };' },
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{
      name: "one-switchable-language",
      setup(build) {
        build.onResolve({ filter: /^test-localization$/ }, () => ({ path: "test-localization", namespace: "test" }))
        build.onLoad({ filter: /.*/, namespace: "test" }, () => ({ contents: localization, loader: "ts", resolveDir: repo }))
        // The product reads the language from settings; here every translate call follows the test's own switch.
        build.onLoad({ filter: /codevalanche(Studio|Settings)Localization\.ts$/ }, async args => {
          const source = await readFile(args.path, "utf8")
          const name = /Studio/u.test(path.basename(args.path)) ? "translateCodevalancheStudio" : "translateCodevalancheSettings"
          const replaced = source.replace(`export function ${name}(`, `function unused_${name}(`)
          assert.notEqual(replaced, source)
          return { loader: "ts", contents: `import { t as switchable } from "test-localization";export const ${name} = switchable;\n${replaced}` }
        })
      },
    }],
  })
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const pageErrors: string[] = []
  page.on("pageerror", error => pageErrors.push(error.message))
  await page.route("**/*", route => route.request().url() === "http://127.0.0.1/fixture"
    ? route.fulfill({ contentType: "text/html", body: "<body></body>" })
    : route.fulfill({ status: 503, json: { ok: false } }))
  await page.goto("http://127.0.0.1/fixture")
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text })
  assert.deepEqual(pageErrors, [])
  return page.evaluate(() => (window as unknown as { read(): Promise<Row[]> }).read())
}

test("each sentence reaches the screen whole in every interface language", async t => {
  const rows = await readEveryLanguage(t)
  assert.ok(rows.length >= 17)
  const english = rows.find(row => row.locale === "en")!

  await t.test("the API key warning names the provider and the expected start", () => {
    assert.ok(english.key.includes("This doesn't look like a key for OpenAI (expected it to start with sk-). You can still save it."), english.key)
    for (const row of rows) assert.ok(row.key.includes(row.expected.key), `${row.locale}: ${row.key}`)
  })
  await t.test("a loading Settings section is announced with its name", () => {
    assert.ok(english.loading.includes("Loading Git settings…"), english.loading)
    for (const row of rows) assert.ok(row.loading.includes(row.expected.loading), `${row.locale}: ${row.loading}`)
  })
  await t.test("a stopped dictation ends in one full stop", () => {
    // Each script has its own full stop; Thai writes none.
    for (const row of rows) for (const text of row.stopped) {
      if (row.locale === "th") assert.doesNotMatch(text, /[.。]$/u, `${row.locale}: ${text}`)
      else assert.match(text, /[.。।።။។۔]$/u, `${row.locale}: ${text}`)
      assert.doesNotMatch(text, /[.。।።။។۔]\s*[.。।።။។۔]$/u, `${row.locale}: ${text}`)
    }
  })
  await t.test("the replacement heading shows quotation marks, not their HTML names", () => {
    assert.ok(english.preview.includes("Replace “old” with “new”"), english.preview)
    for (const row of rows) assert.doesNotMatch(row.preview + row.panel, /&[a-z]+;/u, row.locale)
  })
  await t.test("counts, refusals, undo and the default branch question are single sentences", () => {
    for (const row of rows) {
      for (const text of row.expected.preview) assert.ok(row.preview.includes(text), `${row.locale}: ${text} / ${row.preview}`)
      for (const text of row.expected.panel) assert.ok(row.panel.includes(text), `${row.locale}: ${text} / ${row.panel}`)
      assert.equal(row.branch, row.expected.branch, row.locale)
    }
  })
})
