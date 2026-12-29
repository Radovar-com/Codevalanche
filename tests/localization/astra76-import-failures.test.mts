import assert from "node:assert/strict"
import test from "node:test"

import "../helpers/codevalancheLocalizationTestBundles.mts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import { createCodevalancheTranslator } from "../../lib/localization/codevalancheLocaleMessages.ts"
import { presentCodevalancheFailure } from "../../lib/agent/codevalancheUserFacingFailure.ts"
import * as model from "../../app/studio/settings/_components/codevalancheDesktopImportSectionModel.ts"
import { HookFixture, find, nodes, settle } from "../_helpers/codevalancheSettingsOwnershipHarness.mts"
import { localImportApp } from "../_helpers/codevalancheImportAppFixture.mts"

const RAW = "import_native_failed: EPERM /Users/Private/conversations.json at scanImport (worker.ts:18)"
const SOURCE = { sourceId: "claude-code", label: "Claude Code", installed: true, available: true, unavailableReason: null, conversationCount: 2, storagePath: null }
const RUN = { id: "failed-archive", sourceId: "claude-code", mode: "manual" as const, startedAt: "2026-10-26T10:00:00Z", finishedAt: "2026-10-26T10:00:01Z", conversationsImported: 0, conversationsUpdated: 0, messagesImported: 0, error: RAW }
const STATUS = { ok: true, autosync: { enabled: false, updatedAt: null }, sources: {}, mappedConversationCount: 0, history: [] }
const section = "app/studio/settings/_components/CodevalancheDesktopImportSection.tsx"
const modelFile = "app/studio/settings/_components/codevalancheDesktopImportSectionModel.ts"
const retryWords: Record<string, RegExp> = {
  en: /try again/iu, ro: /încearcă din nou/iu, de: /erneut/iu, es: /(?:vuelve a intentarlo|inténtalo de nuevo)/iu,
  fr: /réessayez/iu, it: /riprova/iu, "pt-BR": /tente novamente/iu, ru: /повторите/iu,
  ta: /மீண்டும்/iu, tr: /(?:yeniden|bir daha) deneyin/iu, id: /coba lagi/iu, vi: /thử lại/iu, hi: /फिर से/iu,
  ja: /もう一度/iu, ko: /다시/iu, "zh-Hans": /重试/u, "zh-Hant": /重試/u, ar: /حاول مرة أخرى/u,
}

function assertNoTechnicalText(tree: unknown) {
  assert.doesNotMatch(JSON.stringify(tree), /import_native_failed|EPERM|\/Users\/Private|worker\.ts/u)
  assert.equal(nodes(tree).filter(node => node.type === "details").length, 0)
}

function mount(locale: typeof CODEVALANCHE_UI_LOCALE_TAGS[number], fetch: (url: string, init?: { method?: string }) => Promise<unknown>) {
  const translator = createCodevalancheTranslator(locale)
  const ImportSourceLogo = new HookFixture().load("app/studio/settings/_components/ImportSourceLogo.tsx",
    ["ImportSourceLogo", "codexPath", "cursorPath"], {
      ...model, ProviderIcon: "provider-icon", AppWindow: "app-window",
    }).leaf()
  const sourceCard = new HookFixture().load(section, ["CodevalancheDesktopImportSourceCard"], {
    ImportSourceLogo, Button: "button", settingsT: translator.t, SETTINGS_ROW_LABEL_CLASS: "", SETTINGS_ROW_DESCRIPTION_CLASS: "",
  }).leaf()
  return new HookFixture().load(section, ["CodevalancheDesktopImportSection"], {
    ImportSourceLogo, CodevalancheDesktopImportSourceCard: sourceCard,
    ...model, fetch, requestCodevalancheRoute: fetch, presentCodevalancheFailure, settingsT: translator.t, useRouter: () => ({ push() {} }),
    Button: "button", Input: "input", Switch: "switch", LoadingState: "loading-state", EmptyState: "empty-state", ErrorState: "error-state", Skeleton: "skeleton", SkeletonRegion: "skeleton-region",
    ChevronDown: "svg", ChevronRight: "svg", ALL_SOURCES_RUNNING: "__all__", ImportConversationSearch: "import-search",
    CodevalancheSettingsFailureText: "failure-text",
    SETTINGS_CARD_CLASS: "", SETTINGS_GROUP_CLASS: "", SETTINGS_GROUP_TITLE_CLASS: "", SETTINGS_PAGE_CLASS: "",
    SETTINGS_PAGE_TITLE_CLASS: "", SETTINGS_ROW_DESCRIPTION_CLASS: "", SETTINGS_ROW_LABEL_CLASS: "",
  })
}

test("archive run outcomes, history and unavailable-source messages do not render raw service errors", () => {
  assert.match(model.formatCodevalancheDesktopImportRunOutcome(RUN).message, /CV-IMPORT-001/u)
  assert.match(model.formatCodevalancheDesktopImportRunOutcome({ ...RUN, sourceId: "chatgpt-export" }).message, /CV-IMPORT-005/u)
  const history = model.listCodevalancheDesktopImportHistoryRows({ history: [RUN], sources: [SOURCE], now: Date.now() })
  assert.match(history[0]!.error!, /CV-IMPORT-001/u)
  const source = model.buildCodevalancheDesktopImportSourceCardView({ source: { ...SOURCE, available: false, unavailableReason: RAW }, lastSyncAt: null, now: Date.now() })
  assert.match(source.stateLabel, /CV-IMPORT-006/u)
  assertNoTechnicalText([history, source, model.formatCodevalancheDesktopImportRunOutcome(RUN)])
})

test("failed archive load stays specific and hides technical text for all 18 locales", async () => {
  for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) {
    const fixture = mount(locale, async () => ({ json: async () => ({ ok: false, error: RAW }) }))
    try {
      fixture.render({ canManage: true })
      await settle()
      fixture.render()
      const alert = find(fixture.tree, node => node.props.role === "alert")
      assert.match(JSON.stringify(alert), /CV-IMPORT-002/u, locale)
      assertNoTechnicalText(fixture.tree)
    } finally { fixture.unmount() }
  }
})

test("archive sync, scan and ChatGPT request failures hide service errors in all 18 locales", async () => {
  for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) {
    const fixture = mount(locale, async (url, init) => ({ json: async () => init?.method === "POST"
      ? { ok: false, error: RAW }
      : url === model.CODEVALANCHE_DESKTOP_IMPORT_SOURCES_ENDPOINT ? { ok: true, sources: [SOURCE] } : STATUS }))
    try {
      fixture.render({ canManage: true })
      await settle()
      fixture.render()
      find(fixture.tree, node => node.type === "switch").props.onCheckedChange(true)
      await settle()
      fixture.render()
      assert.match(JSON.stringify(find(fixture.tree, node => node.props.role === "alert")), /CV-IMPORT-004/u, locale)
      assertNoTechnicalText(fixture.tree)

      const translator = createCodevalancheTranslator(locale)
      nodes(fixture.tree).filter(node => node.type === "button" && node.props.children === translator.t("common.import"))[0]!.props.onClick()
      await settle()
      fixture.render()
      assert.match(JSON.stringify(find(fixture.tree, node => node.props.role === "alert")), /CV-IMPORT-001/u, locale)
      assertNoTechnicalText(fixture.tree)

      find(fixture.tree, node => node.type === "input").props.onChange({ target: { value: "/chosen-export.zip" } })
      fixture.render()
      nodes(fixture.tree).filter(node => node.type === "button" && node.props.children === translator.t("common.import"))[1]!.props.onClick()
      await settle()
      fixture.render()
      assert.match(JSON.stringify(nodes(fixture.tree).filter(node => node.props.role === "alert")), /CV-IMPORT-005/u, locale)
      assertNoTechnicalText(fixture.tree)
    } finally { fixture.unmount() }
  }
})

test("each locale gives archive failures a next step and distinct operation codes", () => {
  const keys = ["settings.import.theImportDidNotRun", "settings.import.codevalancheCouldNotReadWhichAppsCanBe", "settings.import.codevalancheCouldNotReadTheImportStatus", "settings.import.codevalancheCouldNotUpdateBackgroundSync", "settings.import.theChatgptExportCouldNotBeImported", "settings.import.sourceUnavailable"] as const
  const english = createCodevalancheTranslator("en")
  for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) {
    const translator = createCodevalancheTranslator(locale)
    for (const [index, key] of keys.entries()) {
      const message = translator.t(key)
      assert.match(message, new RegExp(`CV-IMPORT-00${index + 1}`, "u"), `${locale}: ${key}`)
      // Words are known here for the first languages only; the rest are read by people.
      if (retryWords[locale]) assert.match(message, retryWords[locale], `${locale}: ${key} needs a next step`)
      assert.doesNotMatch(message, /\{[^}]+\}/u)
      if (locale !== "en") assert.notEqual(message, english.t(key), `${locale} needs its own translation`)
    }
    const outcome = new HookFixture().load(modelFile, ["formatCodevalancheDesktopImportRunOutcome"], {
      settingsT: translator.t,
      CODEVALANCHE_DESKTOP_IMPORT_CHATGPT_EXPORT_SOURCE_ID: "chatgpt-export",
    }).call(RUN)
    assert.match(outcome.message, /CV-IMPORT-001/u)
    assertNoTechnicalText(outcome)
  }
})

test("import titles use distinct local marks even without history or an export entry", async () => {
  const sources = ["claude-code", "codex", "cursor", "future"].map(sourceId =>
    ({ ...SOURCE, sourceId, label: sourceId, installed: false, conversationCount: 0 }))
  const fixture = mount("en", async url => ({ json: async () => url === model.CODEVALANCHE_DESKTOP_IMPORT_SOURCES_ENDPOINT ? { ok: true, sources } : STATUS }))
  try {
    fixture.render({ canManage: true })
    await settle()
    fixture.render()
    const rendered = nodes(fixture.tree)
    const providers = rendered.filter(node => node.type === "provider-icon")
    assert.deepEqual(providers.map(node => node.props.provider), ["anthropic-cli", "openai"])
    assert.equal(providers[1]!.props.symbol, true)
    const paths = rendered.filter(node => node.type === "path").map(node => node.props.d)
    assert.equal(paths.length, 2)
    assert.ok(paths.every(path => /^M/u.test(path)))
    assert.notEqual(paths[0], paths[1])
    assert.equal(find(fixture.tree, node => node.type === "app-window").props["aria-hidden"], "true")
  } finally { fixture.unmount() }
})

test("only explicit ZCode preview enables import, shared histories stay detection-only", async () => {
  const sources = ["t3-code", "synara", "orca", "zcode"].map(sourceId =>
    ({ ...SOURCE, sourceId, label: sourceId, installed: sourceId !== "synara", available: false,
      conversationCount: 0, unavailableReason: sourceId === "zcode" ? "preview" : "detection-only" }))
  const requests: string[] = []
  const bodies: string[] = []
  const fixture = mount("en", async (url, init) => {
    requests.push(url)
    if (init?.method === "POST") bodies.push((init as RequestInit).body as string)
    return { json: async () => url === model.CODEVALANCHE_DESKTOP_IMPORT_SOURCES_ENDPOINT ? { ok: true, sources }
      : url === model.CODEVALANCHE_DESKTOP_IMPORT_ZCODE_PREVIEW_ENDPOINT
        ? { ok: true, sources: [{ ...SOURCE, sourceId: "zcode", label: "ZCode", installed: false }] }
        : STATUS }
  })
  const buttons = (title: string) => nodes(fixture.tree).filter(node => node.type === "button" && node.props.children === title)
  try {
    fixture.render({ canManage: true })
    await settle()
    fixture.render()
    assert.ok(requests.some(url => url.endsWith("/sources?apps=settings")))
    assert.ok(!requests.some(url => url.endsWith("?apps=zcode")))
    assert.equal(buttons("Import").length, 1) // ChatGPT export only
    assert.equal(buttons("Import all").length, 0)
    assert.deepEqual(nodes(fixture.tree).filter(n => n.type === "img").map(n => n.props.src), [
      "/brand/import/zcode.png", "/brand/import/t3-code.svg", "/brand/import/synara.png", "/brand/import/orca.png",
    ])
    assert.match(JSON.stringify(fixture.tree), /Local data found/u)
    const [available, shared] = nodes(fixture.tree).filter(node => node.type === "ul")
    assert.equal(nodes(available).filter(node => node.type === "li").length, 1)
    assert.equal(nodes(shared).filter(node => node.type === "li").length, 3)
    assert.equal(nodes(shared).filter(node => node.type === "button").length, 0)
    assert.deepEqual(nodes(shared).filter(node => node.type === "img").map(node => node.props.src), [
      "/brand/import/t3-code.svg", "/brand/import/synara.png", "/brand/import/orca.png",
    ])
    assert.equal(JSON.stringify(fixture.tree).match(/Direct import is unavailable/gu)?.length, 1)
    assert.match(JSON.stringify(fixture.tree), /last 100 text messages/u)
    buttons("Check history")[0]!.props.onClick()
    await settle()
    fixture.render()
    assert.deepEqual(bodies, [])
    assert.equal(buttons("Import").length, 2)
    buttons("Import all")[0]!.props.onClick()
    await settle()
    fixture.render()
    buttons("Import")[0]!.props.onClick()
    await settle()
    assert.deepEqual(bodies.map(body => JSON.parse(body)), [{ includeZcode: true }, { sourceId: "zcode" }])
  } finally { fixture.unmount() }
})

test("empty, unreadable and orchestration-only sources cannot offer import", () => {
  for (const source of [
    { ...SOURCE, conversationCount: 0 },
    { ...SOURCE, sourceId: "zcode", available: false, unavailableReason: RAW },
    ...["synara", "t3-code", "orca"].map(sourceId => ({ ...SOURCE, sourceId })),
  ]) {
    const card = model.buildCodevalancheDesktopImportSourceCardView({ source, now: 0, lastSyncAt: null })
    assert.equal(card.canImport, false)
    assertNoTechnicalText(card)
  }
})

test("shared profiles explain duplicate risk and only name usable original sources in every locale", async () => {
  const versions = new Set<string>()
  for (const locale of CODEVALANCHE_UI_LOCALE_TAGS) {
    const t = createCodevalancheTranslator(locale).t
    const sources = [
      { ...SOURCE, ...localImportApp("t3-code"), unavailableReason: "shared-profile", available: false },
      { ...SOURCE, sourceId: "codex", label: "Codex" }, { ...SOURCE, conversationCount: 0 },
      { ...SOURCE, ...localImportApp("zcode") },
    ]
    const fixture = mount(locale, async url => ({ json: async () => url.endsWith("apps=settings") ? { ok: true, sources } : STATUS }))
    try {
      fixture.render({ canManage: true })
      await settle()
      fixture.render()
      const copy = JSON.stringify(fixture.tree)
      const explanation = t("settings.import.noDirectImport")
      assert.ok(copy.includes(sources[0]!.label), locale)
      assert.ok(copy.includes(explanation))
      if (locale === "en") assert.match(explanation, /duplicates/u)
      const hint = t("settings.import.availableOriginals", { sources: "Codex" })
      assert.ok(hint.includes("Codex") && copy.includes(hint), locale)
      for (const key of ["settings.archive.showExcerpt", "settings.archive.excerptUnavailable"]) {
        assert.ok(t(key) && t(key) !== key, locale)
      }
      versions.add(hint)
      assertNoTechnicalText(fixture.tree)
    } finally { fixture.unmount() }
  }
  assert.ok(versions.size >= 18)
})

test("settings separate an installed app from a profile and allow a fresh empty preview", () => {
  const view = (sourceId: string, unavailableReason: string | null, available = false) =>
    model.buildCodevalancheDesktopImportSourceCardView({ source: { ...SOURCE, sourceId,
      unavailableReason, available, conversationCount: 0 }, now: 0, lastSyncAt: null })
  assert.match(view("t3-code", "shared-profile").detectionLabel!, /Installed.*Local data found/u)
  assert.equal(view("orca", "detection-only").detectionLabel, "Installed")
  assert.equal(view("zcode", "detection-only").canCheck, false)
  assert.equal(view("zcode", null, true).canCheck, true)
  assert.equal(view("zcode", null, true).canImport, false)
})
