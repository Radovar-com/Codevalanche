// CONTRACT-ui (n10-NATIV, 15 Nov 2026): Maintainer's standing rules for the window, one test per rule,
// each named after the rule in Romanian. Run alone with `npm run test:maintainer-rules`.
// A test here that fails means a rule of Maintainer's was broken: fix the change, not the test. A rule that
// Maintainer himself changes is changed here, with the date and his words.
import "../_helpers/codevalancheTestSandboxIsolate.mts"
// Loaded once, before any rule: two rules' files wait on these bundles, and a file still waiting on
// a load another rule started would put its tests under that other rule's name.
import "../helpers/codevalancheLocalizationTestBundles.mts"
import assert from "node:assert/strict"
import { readdirSync, readFileSync, statSync } from "node:fs"
import test, { describe } from "node:test"
import { fileURLToPath } from "node:url"

import { createAgentChatSubmitFixture } from "../_helpers/agentChatSubmitFixture.mts"
import { readModelSelectorRows, readModelSelectorStructure } from "./_maintainerRulesModelSelectorProbe.mts"

const ROOT = new URL("../../", import.meta.url)

describe("Regula: un mesaj trimis cu Steer cât lucrează agentul intră în aceeași tură, ca în Claude Code și Codex CLI", async () => {
  test("cu id-ul rulării cunoscut, mesajul pleacă imediat la agent, în tura în curs", async () => {
    const steered: Array<[string, string]> = [], queued: string[] = []
    let prompt = "and also the README"
    const seed = createAgentChatSubmitFixture()
    const fixture = createAgentChatSubmitFixture({ entry: {
      chat: { ...seed.entryPorts.chat, agentPrompt: prompt, isRunningAgent: true },
      chatInputRef: { current: { get value() { return prompt } } } as never,
      agentChatRunActivity: { isRunning: true },
      followUpCapability: { steerSupported: true, effectiveBehavior: "steer", unsupportedReason: null },
      activeStudioRunRegistry: { getServerRunId: () => "run_live" },
      desktopAgentProjection: null,
      steerRunningAgent: async (attempt: { runId: string; message: string }) => { steered.push([attempt.runId, attempt.message]); return "delivered" },
      queueFollowUpPrompt: (async (_reason: string, message: string) => { queued.push(message); return "accepted" }) as never,
      steerPresentation: { project() {}, readPrompt: () => prompt, restorePrompt: (m: string) => { prompt = m }, clearPrompt: () => { prompt = "" } },
    } as never })
    assert.equal(await fixture.entryActions.handleRunAgentLoop({ preventDefault() {} } as never, null), "accepted")
    assert.deepEqual(steered, [["run_live", "and also the README"]])
    assert.deepEqual(queued, [], "never kept for the next turn")
  })
  // Without the run's id yet (its first seconds, another tab, a restart) and a start refused because
  // another run holds the conversation: the same tests that proved the A1 and T6 fixes.
  await import("../codevalanche-steer-starting-run.test.mts")
  await import("../chat/n10-nativ-t6-busy-start-steers.test.mts")
})

describe("Regula: aplicația nu arată niciodată bani, doar tokeni și procentul real din limita planului", async () => {
  await import("../localization/n10-no-money-ui.test.mts")
})

// The Carbon selector (Neon, ported 24 Nov 2026), frozen on Maintainer's yes in words: 25 Nov 2026 07:38Z, "de ce nu bagam si selectorul" (Carbon in 1.1.75.1).
// Before it: today's selector, frozen 15 Nov 2026 (p2 60c69f4c). A change here is a change Maintainer asked for in words.
// On 30 Nov 2026 Maintainer approved the ARIA repair for the existing selector actions.
const MODEL_SELECTOR_STRUCTURE: Record<string, string[]> = {
"app/studio/_components/CodevalancheStudioModelPicker.tsx": ["<T>","<HTMLDivElement>","<HTMLButtonElement>","<HTMLInputElement>","<CodevalancheStudioModelPickerAnchor>","aria-checked","<Button>","role=menuitemcheckbox","aria-label","{`codevalanche-model-picker-star-${sanitizeCodevalancheModelPickerTestId(row.key)}`}","<Star>","aria-hidden","role=presentation","role=menuitemradio","<ProviderIcon>","<Zap>","<Check>","{`codevalanche-model-picker-account-unavailable-${rowTestId}`}","{`codevalanche-model-picker-harness-shortfall-${rowTestId}`}","{`codevalanche-model-picker-harness-availability-${sanitizeCodevalancheModelPickerTestId(harness!.harnessId)}`}","role=group","{`codevalanche-model-picker-account-header-${sanitizeCodevalancheModelPickerTestId(section.key)}`}","role=menuitem","{`codevalanche-model-picker-unavailable-${modelTestId}`}","{`codevalanche-model-picker-source-${modelTestId}`}","{`codevalanche-model-picker-unavailable-reason-${modelTestId}`}","{`codevalanche-model-picker-provider-catalog-${sanitizeCodevalancheModelPickerTestId(row.providerId)}`}","\"codevalanche-model-picker-load-failed\"","\"codevalanche-model-picker-retry\"","role=status","<CodevalancheChatModelEmptyStateRoutes>","<CodevalancheStudioModelPickerAutoToggle>","\"codevalanche-model-picker-current-section\"","\"codevalanche-model-picker-no-favorites\"","aria-busy","aria-haspopup","aria-expanded","\"codevalanche-model-picker-limit-dot\"","<ChevronDown>","<FullscreenLayer>","<DialogSurface>","\"codevalanche-model-picker-menu\"","role=menu","\"codevalanche-model-picker-list\"","role=tablist","aria-orientation","role=tab","aria-selected","\"codevalanche-model-picker-tab-favorites\"","<SearchField>","\"codevalanche-model-picker-search\"","\"codevalanche-model-picker-favorites-limit\""],
  "app/studio/_components/CodevalancheStudioComposerModelControls.tsx": ["<ModelControlsViewInput>","<MemoizedModelControls>","<CodevalancheStudioComposerModelControlsView>","<CodevalancheStudioModelPicker>","<CodevalancheStudioEffortPicker>","<ContextWindowMeter>"],
}
const MODEL_SELECTOR_ROWS = [{"id":"opus 5.5","label":"Opus 5.5","binds":"anthropic-cli:opus","variants":["anthropic-cli:opus","anthropic:claude-opus-5-5"],"sources":["anthropic-cli:opus::conn_claude","anthropic:claude-opus-5-5"]},{"id":"gpt 6","label":"GPT-6","binds":"codex:gpt-6","variants":["codex:gpt-6"],"sources":["codex:gpt-6"]},{"id":"qwen 3","label":"Qwen 3","binds":"creator-local:qwen","variants":["creator-local:qwen"],"sources":["creator-local:qwen"]}]

describe("Regula: selectorul de model din compozitor și rândul „Modele favorite” nu se schimbă", () => {
  test("structura selectorului e cea de azi: aceleași elemente, roluri și componente", () => {
    assert.deepEqual(readModelSelectorStructure(ROOT), MODEL_SELECTOR_STRUCTURE)
  })
  test("aceleași rânduri pentru același catalog: un rând pe model, ce leagă un clic și conexiunile lui", () => {
    assert.deepEqual(readModelSelectorRows(), MODEL_SELECTOR_ROWS)
  })
  test("rândul cu modelele favorite e încă în meniu", () => {
    assert.ok(MODEL_SELECTOR_STRUCTURE["app/studio/_components/CodevalancheStudioModelPicker.tsx"]!.includes("\"codevalanche-model-picker-tab-favorites\""))
  })
})

const RETIRED_KINDS = [
  "autonomy.unset_is_automatic", "autonomy.profile_lowered", "autonomy.agent_not_started", "autonomy.agent_capped_by_coordinator",
  "autonomy.profile_undemonstrated", "autonomy.agent_not_started_undemonstrated", "autonomy.agent_push_blocked", "autonomy.mcp_unguarded",
]
const RETIRED_KEYS = [
  "studio.coordinator.notice.profileLowered", "studio.coordinator.notice.agentNotStarted", "studio.coordinator.notice.agentCapped",
  "studio.coordinator.notice.profileUndemonstrated", "studio.coordinator.notice.agentNotStartedUndemonstrated",
  "studio.coordinator.notice.agentPushBlocked", "studio.coordinator.notice.mcpUnguarded", "studio.coordinator.notice.mcpAskOwner",
  "studio.coordinator.notice.mcpOff", "studio.coordinator.notice.unsetIsAutomatic",
]
// A file URL as a disk path (W52): `URL.pathname` is "/C:/..." on Windows, which readFileSync reads
// as C:\C:\...; fileURLToPath gives C:\... there and the same path as before elsewhere.
function diskPath(url: URL, windows?: boolean): string {
  return windows === undefined ? fileURLToPath(url) : fileURLToPath(url, { windows })
}
function uiSources(dir: URL): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const child = new URL(name, dir)
    if (statSync(child).isDirectory()) out.push(...uiSources(new URL(`${name}/`, dir)))
    else if (/\.(ts|tsx)$/.test(name)) out.push(diskPath(child))
  }
  return out
}

describe("Regula nativă: fiecare agent merge ca în CLI-ul lui, iar aplicația nu arată nicio aprobare a ei", () => {
  test("nicio notificare despre o poartă a aplicației (matricea, profilele, push oprit, MCP) nu ajunge pe ecran", () => {
    // 21 Nov 2026 ("Te așteaptă"): the screen shows no stored notice at all, and since 28 Nov the file that
    // turned notices into sentences is gone. No screen names one of the retired kinds, so none can be drawn.
    const used = uiSources(new URL("app/", ROOT)).concat(uiSources(new URL("components/", ROOT)))
      .flatMap(file => RETIRED_KINDS.filter(kind => readFileSync(file, "utf8").includes(`"${kind}"`)).map(kind => `${file}: ${kind}`))
    assert.deepEqual(used, [])
    assert.ok(RETIRED_KINDS.includes("autonomy.agent_push_blocked"))
  })
  test("niciun ecran nu mai folosește textele acelor aprobări", () => {
    const used = uiSources(new URL("app/", ROOT)).concat(uiSources(new URL("components/", ROOT)))
      .flatMap(file => RETIRED_KEYS.filter(key => readFileSync(file, "utf8").includes(key)).map(key => `${file}: ${key}`))
    assert.deepEqual(used, [])
  })
  test("fișierele ecranelor se citesc după calea lor de disc, și pe Windows (W52)", () => {
    const file = new URL("file:///C:/Users/owner/Creator/app/page.tsx")
    assert.equal(file.pathname, "/C:/Users/owner/Creator/app/page.tsx", "why pathname is no disk path there")
    assert.equal(diskPath(file, true), "C:\\Users\\owner\\Creator\\app\\page.tsx")
    assert.equal(diskPath(new URL("file:///home/u/Creator/app/page.tsx"), false), "/home/u/Creator/app/page.tsx")
    assert.ok(uiSources.toString().includes("diskPath(child)") && !uiSources.toString().includes(".pathname"), "the screens' files are read by disk path")
    for (const path of uiSources(new URL("app/", ROOT)).slice(0, 3)) assert.ok(statSync(path).isFile(), path)
  })
})

// n10 poarta finală (C-1, 15 Nov 2026): Maintainer's rule "browserul fără aprobare" (REGULI-MAINTAINER-ACOPERIRE row 16).
describe("Regula: browserul din aplicație nu cere nicio aprobare: agentul deschide site-urile ca în CLI-ul lui", async () => {
  const { createDefaultCodevalancheDesktopBrowserSettings, normalizeCodevalancheDesktopBrowserSettings, resolveCodevalancheDesktopBrowserSiteConsent } =
    await import("../../lib/desktop/settings/browserSettings.ts")
  test("din cutie, orice site e „Permite”; un fișier vechi cu „Permite” rămâne „Permite”", () => {
    assert.equal(createDefaultCodevalancheDesktopBrowserSettings().openWebsites, "allow")
    for (const raw of [undefined, {}, { agentControlEnabled: true, openWebsites: "allow" }, { agentControlEnabled: false }]) {
      const settings = normalizeCodevalancheDesktopBrowserSettings(raw)
      assert.equal(settings.openWebsites, "allow", JSON.stringify(raw))
      assert.equal(resolveCodevalancheDesktopBrowserSiteConsent(settings, "openWebsites", "https://example.com"), "allow", JSON.stringify(raw))
    }
  })
  test("doar alegerea lui Maintainer schimbă asta: Blochează (pe toate sau pe un site) sau Întreabă", () => {
    assert.equal(normalizeCodevalancheDesktopBrowserSettings({ openWebsites: "block" }).openWebsites, "block")
    assert.equal(normalizeCodevalancheDesktopBrowserSettings({ openWebsites: "ask" }).openWebsites, "ask")
    const one = normalizeCodevalancheDesktopBrowserSettings({ siteOverrides: [{ origin: "https://bad.example", openWebsites: "block" }] })
    assert.equal(resolveCodevalancheDesktopBrowserSiteConsent(one, "openWebsites", "https://bad.example"), "block")
    assert.equal(resolveCodevalancheDesktopBrowserSiteConsent(one, "openWebsites", "https://example.com"), "allow")
  })
})

// Poarta finală (15 Nov 2026): the three rules REGULI-MAINTAINER-ACOPERIRE found without a test here.
describe("Regula: bugetul doar anunță, la 80% și la 100%; nu oprește și nu refuză niciun agent", async () => {
  // The engine's side is `n10_maintainer_rules_reguli_tests.rs` (codevalanche-missions); this is the window's.
  await import("../agents/n10-node-budget-announces.test.mts")
})

describe("Regula: limba dictării rămâne „Automat”; nicio limbă scrisă în cod", async () => {
  await import("./n10-reguli-dictare-automat.test.mts")
})

describe("Regula: serverele locale ascultă doar pe 127.0.0.1; puntea telefonului iese în rețea doar cu TLS", async () => {
  await import("./n10-reguli-servere-locale.test.mts")
  // The Node bridge is gone (17 Dec): the rule file above also reads the Rust listener's bind.rs.
})
