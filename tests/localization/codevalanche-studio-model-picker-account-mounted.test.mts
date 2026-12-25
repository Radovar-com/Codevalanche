// The model picker with two accounts of one provider (contract CF02-picker).
// The real picker, per-conversation account memory, selection handlers, chat
// reducer and authority fence are mounted in Chromium: a click on an account's
// row must bind that exact connection, driver, harness and model for the next
// message, and a list from a retired account must bind nothing.
import assert from "node:assert/strict"
import test, { after, before, type TestContext } from "node:test"
import { chromium, type Browser } from "@playwright/test"
import {
  buildCodevalancheChromiumBundle,
  createCodevalancheStudioTranslatorStub,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN } from "../../lib/localization/bundles/enStudio.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_RO } from "../../lib/localization/bundles/roStudio.ts"

const runs = (harnessId: string) => [{ harnessId, executable: true, reason: null }]
const ACCOUNTS = [
  { connectionId: "conn_work", profileId: "work", alias: "Work", isActive: true },
  { connectionId: "conn_personal", profileId: "personal", alias: "Personal", isActive: false },
]
const codex = (modelId: string, label: string) => ({
  id: `codex:${modelId}`, label, provider: "codex", providerStatus: "ready",
  modelChoice: { driverId: "codex", modelId, connectionId: "conn_work", harnessId: "codex" },
  connections: ACCOUNTS, harnessAvailability: runs("codex"),
  reasoningEfforts: ["low", "medium", "high"], defaultReasoningEffort: "medium",
})
const MODELS = [
  codex("gpt-6.1-sol", "GPT-6.1-Sol"),
  codex("gpt-6.1-terra", "GPT-6.1-Terra"),
  { id: "anthropic-cli:claude-opus-5-5", label: "Claude Opus 5.5", provider: "anthropic-cli", providerStatus: "ready",
    modelChoice: { driverId: "anthropic-cli", modelId: "claude-opus-5-5", connectionId: "conn_claude", harnessId: "claude-code" },
    harnessAvailability: runs("claude-code"), reasoningEfforts: ["low", "medium", "high"], defaultReasoningEffort: "medium" },
]

const ENTRY = `
  import React from "react"
  import { createRoot } from "react-dom/client"
  import { CodevalancheStudioModelPicker, getChatModelShortLabel, getChatModelTriggerShortLabel } from "@/app/studio/_components/CodevalancheStudioModelPicker"
  import { resolveCodevalancheStudioModelPickerAnchor } from "@/app/studio/_components/codevalancheStudioModelPickerGeometry"
  import { useAgentChatConversationSelections } from "@/app/studio/_components/containers/useAgentChatConversationSelections"
  import { applyCodevalancheStudioModelBindingSelections, createAgentChatModelSelectionHandlers, createAgentChatModelSelectionResolvers } from "@/app/studio/_components/containers/agentChatModelSelectionActions"
  import { applyAgentChatModelSelectionDecision, selectAgentChatModel } from "@/app/studio/_components/containers/agentChatModelSelection"
  import { createStudioRunAuthorityFence } from "@/app/studio/_components/containers/useStudioRunController"
  import { createInitialStudioChatState, reduceStudioChat } from "@/app/studio/_state/studioChatSlice"

  const saved = [], drafts = {}, errors = []
  window.fetch = async (url, init) => { saved.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : null }); return Response.json({ ok: true }) }
  // The account and model settings the app holds now; a render keeps the ones it was drawn with.
  const live = { identity: "tenant:user:ws", epoch: "epoch_1" }
  const latestExplicitRef = { current: { conversationKey: "", modelAuthorityEpoch: "", modelId: null } }
  const boundKey = { current: "" }

  function Composer() {
    const [conversationId, showConversation] = React.useState("conv_a")
    const [drawn] = React.useState({ ...live })
    const [open, setOpen] = React.useState(false), [view, setView] = React.useState("root")
    const [anchor, setAnchor] = React.useState(null), ref = React.useRef(null)
    const [models, setModels] = React.useState(window.__models)
    const [selected, setSelected] = React.useState({})
    const key = "ws:" + conversationId
    boundKey.current = key
    const chat = React.useMemo(() => ({ ...createInitialStudioChatState({ attachmentBatchId: "batch" }), chatModelOptions: models, ...(selected[key] || { selectedChatModelId: "codex:gpt-6.1-sol" }) }), [models, selected, key])
    const dispatch = action => {
      const next = reduceStudioChat({ chat }, action).chat
      setSelected(all => ({ ...all, [key]: { selectedChatModelId: next.selectedChatModelId, selectedChatModelChoice: next.selectedChatModelChoice, selectedChatRunChoice: next.selectedChatRunChoice } }))
    }
    const own = useAgentChatConversationSelections(key)
    const options = applyCodevalancheStudioModelBindingSelections(models, own.chatModelAccountSelections, own.chatModelHarnessSelections)
    const selectedModel = options.find(model => model.id === chat.selectedChatModelId) || null
    const input = { selectedWorkspace: { id: "ws" }, conversationId, setError: message => { if (message) errors.push(message.key || message) } }
    const fence = createStudioRunAuthorityFence({ workspaceId: "ws", conversationKey: key, activeConversationKey: key,
      modelAuthorityIdentity: drawn.identity, modelAuthorityEpoch: drawn.epoch, isActiveConversationChatStateCurrent: true,
      readBoundConversationKey: () => boundKey.current, readBoundModelAuthorityIdentity: () => live.identity, readBoundModelAuthorityEpoch: () => live.epoch,
      readLatestModelAuthorityIdentity: () => live.identity,
      readCurrentAuthority: () => ({ workspaceId: "ws", conversationKey: key, modelAuthorityIdentity: live.identity, modelAuthorityEpoch: live.epoch }),
      continuationControllers: new Map(), setError: input.setError })
    const composerDraftRef = { current: drafts[key] || null }
    const patchActiveComposerDraft = patch => { drafts[key] = { ...drafts[key], ...patch } }
    const resolvers = createAgentChatModelSelectionResolvers({ input, activeConversationKey: key, modelAuthorityEpoch: drawn.epoch, hasCurrentModelAuthority: fence.hasCurrentModelAuthority,
      latestExplicitChatModelSelectionRef: latestExplicitRef, selectedChatModelReasoning: own.selectedChatModelReasoning, chat, chatWithAccountSelections: { ...chat, chatModelOptions: [...options] },
      selectedChatModel: selectedModel, selectedChatModelIntelligence: own.selectedChatModelReasoning || "medium", accountAdjustedChatModelOptions: options, composerDraftRef })
    const base = modelId => {
      const decision = selectAgentChatModel({ modelId, models: chat.chatModelOptions, currentModelId: chat.selectedChatModelId || "", currentReasoning: own.selectedChatModelReasoning })
      applyAgentChatModelSelectionDecision({ decision, selectModelId: id => dispatch({ type: "chat/setSelectedModelId", modelId: id }),
        setReasoningEffort: own.setSelectedChatModelReasoning, patchComposerDraft: patchActiveComposerDraft, recordNotice() {} })
      return decision
    }
    const handlers = createAgentChatModelSelectionHandlers({ input, chat, activeConversationKey: key, chatModelAccountSelections: own.chatModelAccountSelections, chatModelHarnessSelections: own.chatModelHarnessSelections,
      setChatModelAccountMemory: own.setChatModelAccountMemory, setChatModelHarnessMemory: own.setChatModelHarnessMemory, rejectStaleModelAuthorityAction: fence.rejectStaleModelAuthorityAction,
      hasCurrentModelAuthority: fence.hasCurrentModelAuthority, handleSelectChatModelIdBase: base, handleSelectChatModelWithIntelligenceBase: () => false, handleSelectChatModelIntelligenceBase: () => false,
      patchActiveComposerDraft, resolvers, dispatch, setSelectedChatModelReasoning: own.setSelectedChatModelReasoning })
    window.probe = {
      show: showConversation, setModels, rotate: () => { live.identity = "tenant:someone-else:ws"; live.epoch = "epoch_2" },
      /** What the next message would be admitted with. */
      binding: () => resolvers.resolveChatModelSelectionForSubmit().selectedModelChoice || null,
      draft: () => (drafts[key] && drafts[key].modelChoice) || null, errors: () => [...errors],
      savedSelections: () => saved.filter(entry => entry.url.includes("/conversations/")),
    }
    return <div style={{ padding: 200 }}><CodevalancheStudioModelPicker containerRef={ref} anchor={anchor} view={view} onViewChange={setView} open={open}
      onOpenChange={next => {
        const button = ref.current.querySelector("button").getBoundingClientRect()
        setAnchor(resolveCodevalancheStudioModelPickerAnchor({ trigger: button, viewport: { width: innerWidth, height: innerHeight }, direction: "ltr" }))
        setOpen(next)
      }}
      disabled={false} fallbackNote="" status="live" orderedModelOptions={[...options]} selectedModel={selectedModel} selectedModelId={chat.selectedChatModelId || ""}
      modelFavorites={{ version: 1, items: [] }} availableIntelligenceSet={new Set(["medium"])} selectedIntelligence="medium" selectedIntelligenceLabel="Medium"
      onSelectIntelligence={() => {}} onSelectModelIntelligence={() => {}} onSelectModelId={handlers.handleSelectChatModelId}
      selectedModelShortLabel={selectedModel ? getChatModelShortLabel(selectedModel.label) : ""} selectedModelTriggerShortLabel={selectedModel ? getChatModelTriggerShortLabel(selectedModel.label) : ""}
      triggerLabel={selectedModel ? selectedModel.label : "Select model"} triggerTitle="Models" desktopMode workspaceId="ws" conversationId={conversationId} /></div>
  }
  createRoot(document.getElementById("root")).render(<Composer />)
  window.__ready = true
`

declare global {
  var probe: {
    show(conversationId: string): void; setModels(models: unknown[]): void; rotate(): void
    binding(): Record<string, string> | null; draft(): Record<string, string> | null
    errors(): string[]; savedSelections(): Array<{ url: string; body: { modelPreference?: { modelChoice?: Record<string, string> } } }>
  }
}

let browser: Browser
before(async () => { browser = await chromium.launch({ headless: true }) })
after(async () => { await browser?.close() })
const bundles = new Map<string, Promise<string>>()
function bundle(messages: Record<string, unknown>, locale: string): Promise<string> {
  if (!bundles.has(locale)) bundles.set(locale, buildCodevalancheChromiumBundle({ entry: `globalThis.__models = ${JSON.stringify(MODELS)};\n${ENTRY}`, stubsByModule: {
    "lib/localization/codevalancheStudioLocalization": createCodevalancheStudioTranslatorStub(messages, locale),
  } }))
  return bundles.get(locale)!
}

async function mount(t: TestContext, messages: Record<string, unknown> = CODEVALANCHE_STUDIO_MESSAGES_EN, locale = "en") {
  const { page, errors } = await openCodevalancheChromiumBundle(t, await bundle(messages, locale), { browser })
  t.after(() => page.context().close())
  page.setDefaultTimeout(5_000)
  t.after(() => assert.deepEqual(errors, []))
  const trigger = page.getByTestId("playlist-model-picker-trigger"), menu = page.getByTestId("codevalanche-model-picker-menu")
  return {
    page, trigger, menu,
    /** Opens the menu on the provider's own tab. */
    openOn: async (family: string) => {
      await trigger.click()
      await menu.locator(`[data-codevalanche-model-picker-family="${family}"]`).click()
    },
    account: (name: string) => menu.getByRole("group", { name, exact: true }),
    binding: () => page.evaluate(() => probe.binding()),
  }
}
const bound = (connectionId: string, modelId: string) => ({ driverId: "codex", modelId, connectionId, harnessId: "codex" })

test("a click on the second account's row binds that exact account for the next message, and the trigger names it", async t => {
  const { page, trigger, menu, openOn, account, binding } = await mount(t)
  assert.deepEqual(await binding(), bound("conn_work", "gpt-6.1-sol"))
  await openOn("openai")
  for (const name of ["Work", "Personal"]) {
    assert.deepEqual((await account(name).getByRole("menuitemradio").allInnerTexts()).map(text => text.trim()), ["GPT-6.1-Sol", "GPT-6.1-Terra"], name)
  }
  assert.equal(await account("Work").getByRole("menuitemradio", { checked: true }).innerText(), "GPT-6.1-Sol")
  assert.equal(await account("Personal").getByRole("menuitemradio", { checked: true }).count(), 0, "one row is current, not one per account")

  await account("Personal").getByRole("menuitemradio", { name: "GPT-6.1-Terra" }).click()
  await menu.waitFor({ state: "detached" })
  assert.deepEqual(await binding(), bound("conn_personal", "gpt-6.1-terra"))
  assert.deepEqual(await page.evaluate(() => probe.draft()), bound("conn_personal", "gpt-6.1-terra"), "the stored draft never lags the click")
  assert.deepEqual((await page.evaluate(() => probe.savedSelections())).at(-1)?.body.modelPreference?.modelChoice, bound("conn_personal", "gpt-6.1-terra"))
  assert.match(await trigger.getAttribute("aria-label") ?? "", /GPT-6\.1-Terra · Personal/)
  await openOn("openai")
  assert.equal(await account("Personal").getByRole("menuitemradio", { checked: true }).innerText(), "GPT-6.1-Terra")
  assert.equal(await account("Work").getByRole("menuitemradio", { checked: true }).count(), 0)
})

test("changing only the account keeps the model, and stays in its own conversation", async t => {
  const { page, openOn, account, binding } = await mount(t)
  await openOn("openai")
  await account("Personal").getByRole("menuitemradio", { name: "GPT-6.1-Sol" }).click()
  assert.deepEqual(await binding(), bound("conn_personal", "gpt-6.1-sol"))
  await page.evaluate(() => probe.show("conv_b"))
  await page.waitForFunction(() => probe.binding()?.connectionId === "conn_work")
  await page.evaluate(() => probe.show("conv_a"))
  await page.waitForFunction(() => probe.binding()?.connectionId === "conn_personal")
})

test("the keyboard alone opens, searches an account's row and binds it", async t => {
  const { page, trigger, menu, binding } = await mount(t)
  await trigger.focus()
  await page.keyboard.press("Enter")
  await menu.waitFor()
  await page.waitForFunction(() => document.activeElement?.getAttribute("role") === "menuitemradio")
  await page.keyboard.type("personal terra")
  assert.equal(await page.getByTestId("codevalanche-model-picker-search").inputValue(), "personal terra")
  assert.equal(await menu.getByRole("menuitemradio").count(), 1)
  await page.keyboard.press("Enter")
  await menu.waitFor({ state: "detached" })
  assert.deepEqual(await binding(), bound("conn_personal", "gpt-6.1-terra"))
  assert.equal(await trigger.evaluate(button => button === document.activeElement), true, "focus is back on the trigger")
})

test("another provider's row binds its own driver, harness and connection", async t => {
  const { menu, openOn, binding } = await mount(t)
  await openOn("anthropic")
  await menu.getByRole("menuitemradio", { name: "Claude Opus 5.5" }).click()
  assert.deepEqual(await binding(), { driverId: "anthropic-cli", modelId: "claude-opus-5-5", connectionId: "conn_claude", harnessId: "claude-code" })
})

test("after the signed-in account rotates, a click in the old list is refused out loud and binds nothing", async t => {
  const { page, openOn, account } = await mount(t)
  await openOn("openai")
  await page.evaluate(() => probe.rotate())
  await account("Personal").getByRole("menuitemradio", { name: "GPT-6.1-Terra" }).click()
  await page.waitForFunction(() => probe.errors().length > 0)
  assert.equal(await page.evaluate(() => probe.draft()), null)
  assert.deepEqual(await page.evaluate(() => probe.savedSelections()), [])
})

test("the chosen account disappearing is shown and never replaced by the other one", async t => {
  const { page, openOn, account, menu, binding } = await mount(t)
  await openOn("openai")
  await account("Personal").getByRole("menuitemradio", { name: "GPT-6.1-Sol" }).click()
  await page.evaluate(models => probe.setModels(models), MODELS.map(model => "connections" in model ? { ...model, connections: ACCOUNTS.slice(0, 1) } : model))
  assert.deepEqual(await binding(), bound("conn_personal", "gpt-6.1-sol"), "the run is refused by name, never moved to Work")
  await openOn("openai")
  assert.match(await menu.innerText(), /Account unavailable/)
  assert.equal(await menu.getByRole("menuitemradio", { checked: true }).count(), 0)
})

test("the picker speaks Romanian while account and model names stay as written", async t => {
  const { menu, openOn, account } = await mount(t, CODEVALANCHE_STUDIO_MESSAGES_RO, "ro")
  await openOn("openai")
  assert.equal(await account("Personal").getByRole("menuitemradio").first().innerText(), "GPT-6.1-Sol")
  const label = (CODEVALANCHE_STUDIO_MESSAGES_RO as Record<string, unknown>)["studio.core.searchModels"] as string
  assert.notEqual(label, (CODEVALANCHE_STUDIO_MESSAGES_EN as Record<string, unknown>)["studio.core.searchModels"])
  assert.equal(await menu.getByTestId("codevalanche-model-picker-search").getAttribute("placeholder"), label)
})
