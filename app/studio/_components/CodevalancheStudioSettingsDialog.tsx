"use client"
import { keepCodevalancheSettingsOpenForInlineEscape } from "@/app/studio/settings/_components/codevalancheSettingsInlineEscape"
import { PLAYLIST_TEST_IDS } from "@/components/ui/test-ids"
import type { CodevalancheSettingsSaveFeedback as PreferenceFeedback } from "@/app/studio/settings/_components/CodevalancheSettingsSaveFeedback"
import { patchCodevalancheSettingsGroup, type CodevalancheSettingsGroup } from "@/app/studio/settings/_components/codevalancheSettingsSchema"

import { useCodevalancheConversationTitleSaveQueue } from "./useCodevalancheConversationTitleSaveQueue.ts"
import { CODEVALANCHE_STUDIO_ERROR_CODE, CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { useEffect, useRef, useState, type RefObject } from "react"
import { CODEVALANCHE_STUDIO_CLOSE_SETTINGS_EVENT } from "@/app/studio/_components/codevalancheStudioNavigationEvents"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { PLATFORM_DIALOG_WINDOW_SIZE_CLASS } from "@/lib/ui/dialog-styles"
import {
  CodevalancheDesktopSettingsPanel,
  type CodevalancheDesktopCodexAuthAction,
  type CodevalancheDesktopSettingsSection,
} from "@/app/studio/settings/_components/CodevalancheDesktopSettingsPanel"
import type { CodevalancheDesktopProviderConnectOutcome } from "@/app/studio/_components/codevalancheDesktopSettingsPanelModel"
import {
  buildCodevalancheDesktopSettingsWithProviderPatch,
  saveCodevalancheDesktopProviderOrder,
  saveCodevalancheDesktopModelFavorites,
} from "@/app/studio/_components/codevalancheDesktopSettingsPanelModel"
import {
  fetchCodevalancheDesktopSettings,
  isCodevalancheDesktopSettingsFileDamaged,
  shouldShowCodevalancheDesktopSettingsReadError,
  saveCodevalancheDesktopSettings,
  type CodevalancheDesktopSettingsClientResult,
} from "@/lib/desktop/settings/codevalancheDesktopSettingsClient"
import { UNSUPPORTED_SETTINGS_SCHEMA } from "@/lib/desktop/codevalancheDesktopSettingsFileState"
import {
  CodevalancheDamagedSettingsNoticeView,
  useCodevalancheDamagedSettingsRestore,
} from "@/app/studio/_components/CodevalancheDamagedSettingsNotice"
import { fetchCodevalancheDesktopRuntimeInventory } from "@/lib/desktop/codevalancheDesktopRuntimeInventoryClient"
import { codevalancheCodexAuthFailureKey } from "@/lib/desktop/codevalancheDesktopCodexAuthFailure"
import {
  buildCodevalancheDesktopSettingsProfileKey,
  readCodevalancheDesktopValidatedSettings,
  rememberCodevalancheDesktopValidatedSettings,
} from "@/lib/desktop/settings/codevalancheDesktopSettingsValidatedSnapshot"
import { useCodevalancheSession } from "@/lib/codevalanche/session/useCodevalancheSession"
import {
  resolveCodevalancheDesktopSubscriptionActivation,
  resolveCodevalancheDesktopSubscriptionSettingsMutation,
  type CodevalancheDesktopSubscriptionActivationIntent,
} from "@/lib/desktop/codevalancheDesktopSubscriptionActivation"
import {
  buildCodevalancheDesktopCodexActivationFailure,
  codexDeviceChallenge,
  formatCodevalancheDesktopCodexAuthenticatedButUnavailableNotice,
  getCodevalancheDesktopCodexAuthApiAction,
  isCodevalancheDesktopCodexProviderEnabled,
  isCodevalancheDesktopCodexProviderReady,
  isCodevalancheDesktopCodexRuntimeAuthenticated,
  resolveCodevalancheDesktopCodexActivationIntent,
  shouldOpenCodevalancheDesktopCodexAuthWindow,
  shouldPollCodevalancheDesktopCodexAuthAction,
} from "@/app/studio/_components/codevalancheStudioSettingsCodexHelpers"
import { invalidateCodevalancheDesktopNotificationSettingsCache } from "@/lib/desktop/codevalancheDesktopNotificationsClient"
import {
  type CodevalancheDesktopCompanionSettings,
} from "@/lib/desktop/settings/codevalancheDesktopCompanionSettings"
import {
  type CodevalancheDesktopQuickAskSettings,
} from "@/lib/desktop/codevalancheDesktopQuickAsk"
import {
  normalizeCodevalancheDesktopComposerSettings,
  type CodevalancheDesktopBrowserSettings,
  type CodevalancheDesktopComposerSettings,
  type CodevalancheDesktopDiffSettings,
  type CodevalancheDesktopGitSettings,
  type CodevalancheDesktopPowerSettings,
  type CodevalancheDesktopComputerUseSettings,
  type CodevalancheDesktopProfileSettings,
  type CodevalancheDesktopSettings,
  type CodevalancheDesktopTerminalSettings,
  type CodevalancheNotificationSettings,
} from "@/lib/desktop/codevalancheDesktopSettings"
import { buildCodevalancheDesktopModelAuthoritySignature } from "@/lib/desktop/codevalancheDesktopModelAuthoritySignature"
import type { CodevalancheModelFavoritesUpdate } from "@/lib/desktop/settings/modelFavoritesSettings"
import {
  type CodevalancheDesktopArchiveSettings,
} from "@/lib/desktop/settings/codevalancheDesktopArchiveSettings"
import {
  type CodevalancheDesktopVoiceSettings,
} from "@/lib/desktop/voice/codevalancheDesktopVoiceSettings"
import {
  normalizeCodevalancheDesktopUpdateSettings,
  withCodevalancheDesktopAutomaticCliUpdates,
  withCodevalancheDesktopAutomaticDownload,
  type CodevalancheDesktopUpdateSettings,
} from "@/lib/desktop/updates/codevalancheDesktopUpdateAutoDownload"
import type { CodevalancheDesktopLocalizationSettings } from "@/lib/desktop/localization/index.ts"
import {
  refreshCodevalancheLocalization,
  useCodevalancheLocalization,
} from "@/lib/localization/codevalancheLocalizationRuntime"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import { pollCodevalancheDesktopCodexSettingsUntilAuthenticated } from "@/app/studio/settings/_components/codevalancheDesktopSubscriptionAuthPolling"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization";
import { resolveCodevalancheStudioSettingsScope } from "@/app/studio/_components/codevalancheStudioSettingsScope"
import { splitCodevalancheSettingsMessageForDetails } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsAtoms"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import {
  createCodevalancheSettingsMessage as settingsMessage,
  translateCodevalancheSettingsMessage,
  type CodevalancheSettingsMessage,
} from "@/lib/localization/codevalancheSettingsLocalization"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts";

export type CodevalancheStudioSettingsDialogSection = CodevalancheDesktopSettingsSection
export type CodevalancheStudioSettingsDialogProps = {
  selectedChatModelId?: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
  returnFocusRef: RefObject<HTMLElement | null>
  initialSection: CodevalancheStudioSettingsDialogSection
  workspaces: CodevalancheWorkspaceSummary[]
  /**
   * The project About names, or `null` on a first run.
   *
   * Nullable on purpose: Settings is application-scoped (see
   * `codevalancheStudioSettingsScope.ts`). Requiring a workspace here is what
   * made the gear a no-op for a user who has no project yet — the one person
   * who most needs the providers screen.
   */
  selectedWorkspace: CodevalancheWorkspaceSummary | null
  projectId: string | null
  boundProjectId: string | null
}

/** The Codex auth route refused to start a sign-in; `reasonKey` is its translated reason, when it has one. */
class CodevalancheCodexSignInRequestError extends Error {
  readonly reasonKey: ReturnType<typeof codevalancheCodexAuthFailureKey>
  constructor(reasonKey: ReturnType<typeof codevalancheCodexAuthFailureKey>) {
    super(reasonKey ?? "codex_sign_in_refused")
    this.reasonKey = reasonKey
  }
}

export function CodevalancheStudioSettingsDialog(input: CodevalancheStudioSettingsDialogProps) {
  useCodevalancheLocalization()
  const handingOffToGuide = useRef(false)
  useEffect(() => {
    if (!input.open) return
    handingOffToGuide.current = false
    const closeForGuide = () => {
      handingOffToGuide.current = true
      input.onOpenChange(false)
    }
    window.addEventListener(CODEVALANCHE_STUDIO_CLOSE_SETTINGS_EVENT, closeForGuide)
    return () => window.removeEventListener(CODEVALANCHE_STUDIO_CLOSE_SETTINGS_EVENT, closeForGuide)
  }, [input.open, input.onOpenChange])
  // The three workspace-shaped fields Settings reads, all nullable. See
  // `codevalancheStudioSettingsScope.ts` for why the dialog does not require
  // a workspace at all.
  const settingsScope = resolveCodevalancheStudioSettingsScope(input.selectedWorkspace)
  // The identity a remembered configuration belongs to. `null` until the session
  // resolves, which is deliberately a snapshot MISS rather than a guess: Guest
  // and an account are different tenants with different settings documents.
  const { session: settingsSession } = useCodevalancheSession()
  const settingsProfileKey = buildCodevalancheDesktopSettingsProfileKey(settingsSession)
  // Owner, 30 Oct 2026: limits live inside each AI's page under Your AIs, not
  // on a page of their own. A request for the old Limits page opens Your AIs.
  const [requestedSection, setActiveSection] = useState<CodevalancheStudioSettingsDialogSection>(input.initialSection)
  const activeSection: CodevalancheStudioSettingsDialogSection = requestedSection === "limits" ? "providers" : requestedSection
  const [pageError] = useState<string | null>(null)
  const [desktopSettingsResult, updateDesktopSettingsResult] = useState<CodevalancheDesktopSettingsClientResult | null>(null)
  const latestDesktopSettingsResultRef = useRef<CodevalancheDesktopSettingsClientResult | null>(null)
  function setDesktopSettingsResult(result: CodevalancheDesktopSettingsClientResult | null, fromCurrentWrite = false) {
    // A different validated document owns the presentation now. Inventory-only
    // merges keep their revision, and the guarded writer publishes its own
    // receipt without retiring itself.
    if (!fromCurrentWrite && result?.ok && result.revision
      && result.revision !== latestDesktopSettingsResultRef.current?.revision) {
      settingsWriteScopeRef.current = {
        ...settingsWriteScopeRef.current,
        generation: settingsWriteScopeRef.current.generation + 1,
      }
      setIsDesktopSettingsSaving(false)
    }
    // A failed save or refresh that describes no other document says nothing
    // about the saved one: its settings are factory values, so the validated
    // document stays on screen and only the error is reported. A conflict or an
    // unreadable file does describe the document and still replaces it.
    const describesNothingNew = result !== null && !result.ok && !result.writable
      && (result.loadState ?? null) === null && latestDesktopSettingsResultRef.current?.ok === true
    if (!describesNothingNew) {
      latestDesktopSettingsResultRef.current = result
      updateDesktopSettingsResult(result)
    }
    // Single funnel, so every path that produces a validated document — first
    // read, refresh, save, inventory merge — leaves the same thing behind for
    // the next open. The snapshot itself refuses anything unvalidated.
    if (result) rememberCodevalancheDesktopValidatedSettings(settingsProfileKey, result)
    if (!fromCurrentWrite && result?.error && shouldShowCodevalancheDesktopSettingsReadError(result)) {
      setDesktopSettingsError(technicalSettingsError(result.error, "read"))
    }
  }
  const [isDesktopSettingsLoading, setIsDesktopSettingsLoading] = useState(false)
  const [isDesktopSettingsSaving, setIsDesktopSettingsSaving] = useState(false)
  const [desktopSettingsError, setDesktopSettingsError] = useState<CodevalancheSettingsMessage | null>(null)
  const [desktopPreferenceFeedback, setDesktopPreferenceFeedback] = useState<PreferenceFeedback | null>(null)
  useEffect(() => { setDesktopPreferenceFeedback(null) }, [input.open, activeSection, settingsProfileKey])
  const [desktopSettingsNotice, setDesktopSettingsNotice] = useState<CodevalancheSettingsMessage | null>(null)
  const [deviceNotice, setDeviceNotice] = useState<{ profile: typeof settingsProfileKey; message: CodevalancheSettingsMessage } | null>(null)
  const deviceAttempt = useRef(0)
  useEffect(() => {
    setDeviceNotice(null)
    return () => { deviceAttempt.current += 1 }
  }, [input.open, settingsProfileKey])
  const desktopSettingsLoadGenerationRef = useRef(0)
  const desktopSettingsReadControllerRef = useRef<AbortController | null>(null)
  const providerSettingsSaveInFlightRef = useRef(false)
  /**
   * WHO OWNS THE PRESENTATION A WRITE IS ALLOWED TO SPEAK INTO.
   *
   * The GET path has had a profile key and a load generation for a while. The
   * WRITE path had neither: a save begun under identity A resolved into shared
   * state — result, latest-result ref, remembered snapshot, error, notice and
   * the settings-changed broadcast — without ever asking whether A was still
   * the identity on screen. Signing out and back in, or adopting Guest into an
   * account, is exactly that transition, and A's answer landed in B.
   *
   * The fence is one pair: the profile this write belongs to, and the
   * generation it took. The generation moves when a newer write starts AND
   * when the profile, open lifecycle or validated document changes, so a
   * retired receipt cannot replace the presentation that superseded it. Held
   * in a ref rather than read from the render closure on purpose — the
   * continuation must compare against the CURRENT identity, not the one its
   * handler was built under.
   */
  const settingsWriteScopeRef = useRef<{ profileKey: string | null; generation: number }>({
    profileKey: settingsProfileKey,
    generation: 0,
  })
  if (settingsWriteScopeRef.current.profileKey !== settingsProfileKey) {
    settingsWriteScopeRef.current = {
      profileKey: settingsProfileKey,
      generation: settingsWriteScopeRef.current.generation + 1,
    }
  }
  const damagedSettingsRestore = useCodevalancheDamagedSettingsRestore((restored) => {
    setDesktopSettingsResult(restored)
    setDesktopSettingsError(null)
  }, input.open ? settingsProfileKey : undefined, desktopSettingsResult?.ok === true)
  // #190: a technical failure is a plain sentence with the app's own words behind Details.
  const desktopSettingsErrorView = desktopSettingsError
    ? splitCodevalancheSettingsMessageForDetails(desktopSettingsError, "settings.dialog.operationFailedPlain")
    : null
  function technicalSettingsError(technical: string, operation?: "read") {
    if (technical === UNSUPPORTED_SETTINGS_SCHEMA) return settingsMessage("settings.localModels.modelSettings.unsupportedSaved")
    if (operation === "read") return settingsMessage("settings.dialog.couldNotLoadDesktopSettings")
    return settingsMessage("settings.dialog.technicalFailure", { technical })
  }
  // Keep the visible section in sync when the dialog is re-opened onto a new
  // target section (for example, About from release history).
  useEffect(() => {
    if (input.open) setActiveSection(input.initialSection)
  }, [input.open, input.initialSection])

  useEffect(() => {
    if (!input.open) return
    let cancelled = false
    const controller = new AbortController()
    desktopSettingsReadControllerRef.current?.abort()
    desktopSettingsReadControllerRef.current = controller
    const settingsLoadGeneration = ++desktopSettingsLoadGenerationRef.current
    // 4A.2: reopening paints the last configuration THIS profile validated and
    // revalidates behind it. A miss (first open, another identity, a session
    // that has not resolved) still clears, so the dialog never shows a document
    // that belongs to someone else.
    const remembered = readCodevalancheDesktopValidatedSettings(settingsProfileKey)
    setDesktopSettingsResult(remembered)
    setIsDesktopSettingsLoading(remembered === null)
    // A write begun under the previous identity is fenced out of this
    // presentation and will not release the flag here, so the new scope starts
    // from "not saving" rather than inheriting a spinner it can never clear.
    setIsDesktopSettingsSaving(false)
    setDesktopSettingsError(null)
    setDesktopSettingsNotice(null)
    void fetchCodevalancheDesktopSettings(undefined, { signal: controller.signal })
      .then((settingsResult) => {
        if (!cancelled && settingsLoadGeneration === desktopSettingsLoadGenerationRef.current) setDesktopSettingsResult(settingsResult)
      })
      .catch((error) => {
        if (!cancelled && settingsLoadGeneration === desktopSettingsLoadGenerationRef.current) {
          setDesktopSettingsError(error instanceof Error ? technicalSettingsError(error.message) : settingsMessage("settings.dialog.couldNotLoadDesktopSettings"))
        }
      })
      .finally(() => {
        if (!cancelled) {
          if (settingsLoadGeneration === desktopSettingsLoadGenerationRef.current) {
            setIsDesktopSettingsLoading(false)
          }
        }
      })
    return () => {
      cancelled = true
      controller.abort()
      settingsWriteScopeRef.current = {
        ...settingsWriteScopeRef.current,
        generation: settingsWriteScopeRef.current.generation + 1,
      }
    }
  }, [input.open, settingsProfileKey])

  /**
   * 4A.1: the Settings GET no longer produces runtime evidence — it attaches it
   * only when the server already held it, and says `runtimeInventoryPending`
   * otherwise. The inventory has its own route, which serves a persisted
   * snapshot immediately and refreshes behind it, so the providers screen gets
   * its accounts and CLI verdicts from there while General, Appearance and
   * Terminal are already editable.
   *
   * Merged rather than held separately so the panel model keeps its single
   * source: it binds inventory evidence to the exact settings object it renders.
   */
  useEffect(() => {
    if (!input.open) return
    if (!desktopSettingsResult?.ok) return
    if (desktopSettingsResult.runtimeInventoryPending !== true) return
    let cancelled = false
    const settingsLoadGeneration = desktopSettingsLoadGenerationRef.current
    void fetchCodevalancheDesktopRuntimeInventory({ refresh: false })
      .then((inventoryResult) => {
        if (cancelled || settingsLoadGeneration !== desktopSettingsLoadGenerationRef.current) return
        if (!inventoryResult.ok || !inventoryResult.inventory) return
        const current = latestDesktopSettingsResultRef.current
        // Only the result this effect was armed for: a save or a refresh that
        // landed meanwhile owns its own evidence.
        if (!current?.ok || current.revision !== desktopSettingsResult.revision) return
        const merged = {
          ...current,
          runtimeInventory: inventoryResult.inventory,
          runtimeInventoryPending: false,
        }
        setDesktopSettingsResult(merged)
      })
      .catch(() => {
        // Presentation evidence only. The providers screen keeps the state it
        // has; nothing here may turn a failed inventory read into a settings
        // error that hides an editable preference.
      })
    return () => {
      cancelled = true
    }
  }, [input.open, desktopSettingsResult?.revision, desktopSettingsResult?.runtimeInventoryPending, settingsProfileKey])

  useEffect(() => {
    if (!input.open) return
    let cancelled = false
    const reloadDesktopSettings = (event: Event) => {
      const settingsLoadGeneration = ++desktopSettingsLoadGenerationRef.current
      desktopSettingsReadControllerRef.current?.abort()
      const detail = (event as CustomEvent<{
        settingsResult?: CodevalancheDesktopSettingsClientResult
        settingsProfileKey?: string | null
      }>).detail
      // A payload that names another identity is not this dialog's document.
      // An unscoped event (an older publisher, or an external change) still
      // triggers the ordinary re-read below.
      const savedResult = detail?.settingsProfileKey !== undefined
        && detail.settingsProfileKey !== settingsProfileKey
        ? undefined
        : detail?.settingsResult
      if (savedResult?.ok) {
        setDesktopSettingsResult(savedResult)
        setIsDesktopSettingsLoading(false)
        setDesktopSettingsError(null)
        return
      }
      // Refresh in place: removing the current model unmounts every provider
      // accordion and loses its expanded state, scroll position and focus.
      setIsDesktopSettingsLoading(true)
      setDesktopSettingsError(null)
      const controller = new AbortController()
      desktopSettingsReadControllerRef.current = controller
      void fetchCodevalancheDesktopSettings(undefined, { signal: controller.signal })
        .then((settingsResult) => {
          if (cancelled || settingsLoadGeneration !== desktopSettingsLoadGenerationRef.current) return
          setDesktopSettingsResult(settingsResult)
        })
        .catch((error) => {
          if (!cancelled && settingsLoadGeneration === desktopSettingsLoadGenerationRef.current) {
            setDesktopSettingsError(error instanceof Error ? technicalSettingsError(error.message) : settingsMessage("settings.dialog.couldNotRefreshDesktopSettings"))
          }
        })
        .finally(() => {
          if (!cancelled && settingsLoadGeneration === desktopSettingsLoadGenerationRef.current) {
            setIsDesktopSettingsLoading(false)
          }
        })
    }

    window.addEventListener("codevalanche-desktop-settings-changed", reloadDesktopSettings)
    return () => {
      cancelled = true
      desktopSettingsReadControllerRef.current?.abort()
      window.removeEventListener("codevalanche-desktop-settings-changed", reloadDesktopSettings)
    }
  }, [input.open, settingsProfileKey])

  function handleClose() {
    input.onOpenChange(false)
  }

  async function saveDesktopSettingsSnapshot(
    settings: CodevalancheDesktopSettings,
    base: CodevalancheDesktopSettingsClientResult | null = desktopSettingsResult,
  ) {
    const result = await saveCodevalancheDesktopSettings(settings, undefined, { expectedRevision: base?.revision ?? null })
    // PUT returns the saved preferences, not a fresh CLI/account inventory.
    // Retain that presentation evidence when only preferences changed; otherwise
    // connected accounts and their model checkboxes disappear after a save.
    const runtimeSettingsKey = (value: CodevalancheDesktopSettings) => JSON.stringify(value.providers.map(provider => [
      provider.providerId, provider.baseUrlOverride, provider.secretRef,
    ]))
    if (result.ok && !result.runtimeInventory && base?.runtimeInventory
      && runtimeSettingsKey(result.settings) === runtimeSettingsKey(base.settings)) {
      return { ...result, runtimeInventory: base.runtimeInventory }
    }
    return result
  }

  function publishCodevalancheDesktopSettingsChanged(forceModelAuthorityChanged = false) {
    const savedResult = latestDesktopSettingsResultRef.current
    if (!savedResult?.ok) {
      window.dispatchEvent(new Event("codevalanche-desktop-settings-changed"))
      return
    }
    // The same definition the models route keys its response cache on, so a
    // save either changes both or neither: see
    // lib/desktop/codevalancheDesktopModelAuthoritySignature.ts.
    const modelAuthoritySignature = buildCodevalancheDesktopModelAuthoritySignature
    window.dispatchEvent(new CustomEvent("codevalanche-desktop-settings-changed", {
      detail: {
        settingsResult: savedResult,
        // Whose document this is. A reader that knows its own identity can now
        // refuse a payload that belongs to another one instead of adopting it.
        settingsProfileKey: settingsWriteScopeRef.current.profileKey,
        modelAuthorityChanged: forceModelAuthorityChanged || !desktopSettingsResult?.ok ||
          modelAuthoritySignature(desktopSettingsResult.settings) !== modelAuthoritySignature(savedResult.settings),
      },
    }))
  }

  type CodevalancheDesktopSettingsWriteFence = { readonly profileKey: string | null; readonly generation: number }
  type CodevalancheDesktopSettingsWriteOutcome = {
    /** The write itself. `false` also covers a refusal that never reached the wire. */
    readonly ok: boolean
    /** Whether this result was allowed to reach the presentation it started in. */
    readonly applied: boolean
    readonly result: CodevalancheDesktopSettingsClientResult | null
    readonly refused: "unavailable" | "busy" | "not_writable" | null
  }

  function beginDesktopSettingsWrite(): CodevalancheDesktopSettingsWriteFence {
    const next = {
      profileKey: settingsWriteScopeRef.current.profileKey,
      generation: settingsWriteScopeRef.current.generation + 1,
    }
    settingsWriteScopeRef.current = next
    return next
  }

  function desktopSettingsWriteOwnsPresentation(fence: CodevalancheDesktopSettingsWriteFence): boolean {
    const current = settingsWriteScopeRef.current
    return current.profileKey === fence.profileKey && current.generation === fence.generation
  }

  /**
   * The one write path for every section in this dialog.
   *
   * Fifteen handlers used to repeat the same six lines — guard, save, set the
   * result, invalidate, raise the error or publish, clear the saving flag — and
   * the fence has to hold on all of them, so it lives here once rather than in
   * fifteen copies that can drift apart. A save may still COMPLETE for the
   * profile it began in; what it may not do is speak into a presentation that
   * has since become somebody else's.
   */
  async function writeDesktopSettingsThroughFence(
    perform: (base: CodevalancheDesktopSettingsClientResult) => Promise<CodevalancheDesktopSettingsClientResult>,
    options: {
      readonly clearNotice?: boolean
      readonly holdProviderSaveLock?: boolean
      readonly afterResult?: () => void
      readonly onApplied?: () => void
      readonly failureMessage?: CodevalancheSettingsMessage
    } = {},
  ): Promise<CodevalancheDesktopSettingsWriteOutcome> {
    const base = desktopSettingsResult
    if (!base) return { ok: false, applied: false, result: null, refused: "unavailable" }
    if (isDesktopSettingsSaving || (options.holdProviderSaveLock && providerSettingsSaveInFlightRef.current)) {
      return { ok: false, applied: false, result: null, refused: "busy" }
    }
    if (!base.writable) {
      setDesktopSettingsError(settingsMessage("settings.common.settingsStorageIsNotWritableYet"))
      return { ok: false, applied: false, result: null, refused: "not_writable" }
    }
    const fence = beginDesktopSettingsWrite()
    if (options.holdProviderSaveLock) providerSettingsSaveInFlightRef.current = true
    setIsDesktopSettingsSaving(true)
    setDesktopSettingsError(null)
    if (options.clearNotice) setDesktopSettingsNotice(null)
    try {
      const result = await perform(base)
      if (!desktopSettingsWriteOwnsPresentation(fence)) {
        return { ok: result.ok, applied: false, result, refused: null }
      }
      setDesktopSettingsResult(result, true)
      options.afterResult?.()
      if (!result.ok) {
        const message = result.error ? technicalSettingsError(result.error) : options.failureMessage ?? null
        if (message) setDesktopSettingsError(message)
      } else {
        publishCodevalancheDesktopSettingsChanged()
        options.onApplied?.()
      }
      return { ok: result.ok, applied: true, result, refused: null }
    } finally {
      if (options.holdProviderSaveLock) providerSettingsSaveInFlightRef.current = false
      // Released only by the scope that took it. A transition clears the flag
      // itself when it arms the new profile's read, so it cannot stay stuck.
      if (desktopSettingsWriteOwnsPresentation(fence)) setIsDesktopSettingsSaving(false)
    }
  }

  async function handleDesktopProviderSettingsSave(providerInput: {
    providerId: string
    enabled: boolean
    baseUrlOverride: string
    secretName: string
    pinnedModelId: string
    hiddenModelIds?: readonly string[]
    modelVisibilityChange?: { modelId: string; visible: boolean }
    modelSettingsChange?: import("@/lib/desktop/settings/connectionModelSettings").CodevalancheConnectionModelSettingsChange
  }): Promise<void> {
    const outcome = await writeDesktopSettingsThroughFence((base) => saveDesktopSettingsSnapshot(
      buildCodevalancheDesktopSettingsWithProviderPatch(
        base,
        providerInput.providerId,
        {
          enabled: providerInput.enabled,
          baseUrlOverride: providerInput.baseUrlOverride,
          secretName: providerInput.secretName,
          pinnedModelId: providerInput.pinnedModelId,
          ...(providerInput.hiddenModelIds !== undefined
            ? { hiddenModelIds: providerInput.hiddenModelIds }
            : {}),
          ...(providerInput.modelVisibilityChange ? { modelVisibilityChange: providerInput.modelVisibilityChange } : {}),
          ...(providerInput.modelSettingsChange ? { modelSettingsChange: providerInput.modelSettingsChange } : {}),
        },
      ),
    ), { holdProviderSaveLock: true, failureMessage: settingsMessage("settings.dialog.providerSyncFailed") })
    throwDesktopProviderWriteRefusal(outcome, "desktop_provider_settings_sync_failed")
  }
  async function handleDesktopProviderOrderChange(providerOrder: readonly string[]): Promise<void> {
    const outcome = await writeDesktopSettingsThroughFence(
      (base) => saveCodevalancheDesktopProviderOrder(base, providerOrder, saveDesktopSettingsSnapshot),
      { holdProviderSaveLock: true, failureMessage: settingsMessage("settings.dialog.providerOrderSaveFailed") },
    )
    throwDesktopProviderWriteRefusal(outcome, "desktop_provider_order_sync_failed")
  }
  async function handleDesktopModelFavoritesChange(update: CodevalancheModelFavoritesUpdate): Promise<boolean> {
    const outcome = await writeDesktopSettingsThroughFence(
      base => saveCodevalancheDesktopModelFavorites(base, update, saveDesktopSettingsSnapshot),
      { holdProviderSaveLock: true, failureMessage: settingsMessage("settings.favorites.saveFailed") },
    )
    return outcome.applied && outcome.ok
  }
  /**
   * The provider screens await their save and show their own failure, so a
   * refusal has to reach them as a rejection — including the refusal that is
   * new here: a write whose profile stopped owning the screen never reports
   * success into it.
   */
  function throwDesktopProviderWriteRefusal(
    outcome: CodevalancheDesktopSettingsWriteOutcome,
    syncFailure: string,
  ): void {
    if (outcome.refused === "unavailable") throw new CodevalancheStudioError("desktop_provider_settings_unavailable")
    if (outcome.refused === "busy") throw new CodevalancheStudioError("desktop_provider_settings_busy")
    if (outcome.refused === "not_writable") throw new CodevalancheStudioError("desktop_provider_settings_not_writable")
    if (!outcome.ok) throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.desktopProviderSettingsSyncFailed, syncFailure)
  }
  /** Preference saves reuse the dialog's revision and identity fence. */
  async function writeDesktopPreference(
    key: CodevalancheSettingsGroup,
    value: unknown | ((base: CodevalancheDesktopSettings) => unknown),
    options: { afterResult?: () => void; onApplied?: () => void; clearNotice?: boolean } = {},
  ): Promise<boolean> {
    setDesktopPreferenceFeedback(null)
    const outcome = await writeDesktopSettingsThroughFence(
      base => saveDesktopSettingsSnapshot(patchCodevalancheSettingsGroup(
        base.settings, key, typeof value === "function" ? value(base.settings) : value,
      )),
      {
        clearNotice: true,
        ...options,
        failureMessage: settingsMessage("settings.dialog.operationFailedPlain"),
        onApplied: () => {
          setDesktopPreferenceFeedback({ kind: "saved", section: activeSection, profileKey: settingsProfileKey, message: settingsMessage("settings.navigation.savedOnThisDevice") })
          options.onApplied?.()
        },
      },
    )
    if ((outcome.applied && !outcome.ok) || outcome.refused) {
      setDesktopPreferenceFeedback({ kind: "error", section: activeSection, profileKey: settingsProfileKey, message: settingsMessage("settings.dialog.operationFailedPlain") })
    }
    return outcome.applied && outcome.ok
  }

  async function handleDesktopNotificationsChange(next: CodevalancheNotificationSettings) {
    await writeDesktopPreference("notifications", next, { afterResult: invalidateCodevalancheDesktopNotificationSettingsCache, clearNotice: false })
  }
  const enqueueConversationTitleSave = useCodevalancheConversationTitleSaveQueue({
    profileKey: settingsProfileKey,
    isSaving: isDesktopSettingsSaving,
    onSave: (value) => writeDesktopSettingsThroughFence(
      (base) => saveDesktopSettingsSnapshot({
        ...base.settings,
        composer: { ...normalizeCodevalancheDesktopComposerSettings(base.settings.composer), conversationTitleInstructions: value },
      }),
      { clearNotice: true },
    ),
  })
  async function handleDesktopComposerChange(next: CodevalancheDesktopComposerSettings) {
    if ((next.conversationTitleInstructions ?? "") !== (desktopSettingsResult?.settings.composer?.conversationTitleInstructions ?? "")) {
      enqueueConversationTitleSave(next.conversationTitleInstructions ?? "")
      return
    }
    await writeDesktopPreference("composer", next)
  }
  /**
   * Persist the interface language and the clock.
   *
   * Publishing is not optional here. The localization runtime lives in another
   * React tree, and the surfaces that follow the clock — the timeline, Activity,
   * automations, the archive — read it from there. Without the publish, the
   * user would change the language, watch the selector move, and see nothing
   * else in the product change until the next app start.
   */
  async function handleDesktopLocalizationChange(next: CodevalancheDesktopLocalizationSettings) {
    await writeDesktopPreference("localization", next, { onApplied: () => { void refreshCodevalancheLocalization() } })
  }
  /**
   * Performance & Power.
   *
   * Written through the same settings authority as everything else — no
   * localStorage copy, no second file. Electron main reads
   * `power.keepAwakeDuringActiveTasks` straight from that file when it decides
   * whether to hold the request, so the switch takes effect on the NEXT
   * reconcile (the next activity publish, or the next time this screen reads the
   * status) rather than at the next app start.
   */
  async function handleDesktopPowerChange(next: CodevalancheDesktopPowerSettings) {
    await writeDesktopPreference("power", next)
  }
  /**
   * W6-TRAY: the system-wide Quick Ask shortcut. The desktop shell re-reads
   * the settings file every couple of seconds, so a saved change (or the
   * switch turned off) takes effect without a restart.
   */
  async function handleDesktopQuickAskChange(next: CodevalancheDesktopQuickAskSettings) {
    await writeDesktopPreference("quickAsk", next)
  }
  /**
   * The companion preference.
   *
   * Same shape as every other block writer in this dialog, and deliberately so:
   * the pet, its sound, an imported sheet and the play record all go through the
   * one validated atomic PUT, so nothing about a decoration gets its own
   * side-door into settings.json.
   */
  async function handleDesktopCompanionChange(next: CodevalancheDesktopCompanionSettings) {
    await writeDesktopPreference("companion", next)
  }
  async function handleDesktopComputerUseChange(next: CodevalancheDesktopComputerUseSettings) {
    await writeDesktopPreference("computerUse", next)
  }
  async function handleDesktopBrowserChange(next: CodevalancheDesktopBrowserSettings) {
    await writeDesktopPreference("browser", next)
  }
  /**
   * App Archive: the auto-archive automation.
   *
   * Same authority, same file, no second store — the sweep planner on the server
   * reads `archive` straight out of settings.json, so the switch on screen and
   * the job that acts on it can never be looking at different values.
   *
   * Returns the promise rather than firing and forgetting, because the archive
   * section awaits it: the first sweep must not start until the preference that
   * authorised it is actually saved.
   */
  /**
   * Settings > Voice. Saved through the same fence as every section, and
   * published on the settings event, which is how an open composer follows a
   * new destination, language or spoken-reply choice without a reload.
   */
  async function handleDesktopVoiceChange(next: CodevalancheDesktopVoiceSettings) {
    await writeDesktopPreference("voice", next)
  }
  async function handleDesktopArchiveChange(next: CodevalancheDesktopArchiveSettings) {
    return writeDesktopPreference("archive", next)
  }

  /** About: consent to download verified application updates, never install them. */
  async function handleDesktopUpdatesChange(next: CodevalancheDesktopUpdateSettings) {
    await writeDesktopPreference("updates", (base: CodevalancheDesktopSettings) => withCodevalancheDesktopAutomaticDownload(base.updates, normalizeCodevalancheDesktopUpdateSettings(next).automaticDownload))
  }
  /** AI Providers, CLIs: automatic CLI updates, on unless the person turns them off. */
  async function handleDesktopCliAutoUpdateChange(enabled: boolean) {
    await writeDesktopSettingsThroughFence(
      (base) => saveDesktopSettingsSnapshot({ ...base.settings, updates: withCodevalancheDesktopAutomaticCliUpdates(base.settings.updates, enabled) }),
      { clearNotice: true },
    )
  }
  /**
   * Persist a settings object the restore-defaults model produced.
   *
   * Writes it WHOLE rather than spreading a named field over the current
   * settings, and that is the point: the model already proved, path by path,
   * that this object differs from the current one only where the section’s own
   * keys allowed. Re-deriving the change here would be a second opinion about
   * scope, and the one the user confirmed was the first.
   */
  /** False when nothing was written, so the card says so instead of closing in silence. */
  async function handleDesktopSettingsRestore(next: CodevalancheDesktopSettings): Promise<boolean> {
    const outcome = await writeDesktopSettingsThroughFence(
      () => saveDesktopSettingsSnapshot(next),
      { clearNotice: true, afterResult: invalidateCodevalancheDesktopNotificationSettingsCache },
    )
    return outcome.ok
  }
  async function handleDesktopTerminalChange(next: CodevalancheDesktopTerminalSettings) {
    await writeDesktopPreference("terminal", next)
  }
  async function handleDesktopDiffChange(next: CodevalancheDesktopDiffSettings) {
    await writeDesktopPreference("diff", next)
  }
  async function handleDesktopGitChange(next: CodevalancheDesktopGitSettings) {
    await writeDesktopPreference("git", next)
  }
  async function handleDesktopProfileChange(next: CodevalancheDesktopProfileSettings): Promise<boolean> {
    return writeDesktopPreference("profile", next)
  }
  /** The real outcome: an ignored (save in progress) or failed action is never reported as done. */
  async function handleDesktopProviderConnect(providerId: string, action: CodevalancheDesktopCodexAuthAction): Promise<CodevalancheDesktopProviderConnectOutcome> {
    if (providerId !== "codex" || isDesktopSettingsSaving) return "failed"
    let outcome: CodevalancheDesktopProviderConnectOutcome = "failed"
    setIsDesktopSettingsSaving(true)
    setDesktopSettingsError(null)
    setDesktopSettingsNotice(null)
    const attempt = ++deviceAttempt.current
    setDeviceNotice(null)
    const authWindow = shouldOpenCodevalancheDesktopCodexAuthWindow(action)
      ? window.open("about:blank", "_blank")
      : null
    try {
      let authRequestError: string | null = null
      let activationIntent = resolveCodevalancheDesktopCodexActivationIntent(action)
      if (action !== "codex_refresh" && action !== "codex_enable") {
        const body: Record<string, string> = {
          action: getCodevalancheDesktopCodexAuthApiAction(action),
        }
        const response = await requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche-desktop/codex/auth"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          cache: "no-store",
        })
        const payload = await response.json().catch(() => ({})) as {
          ok?: boolean
          authUrl?: string | null
          userCode?: unknown
          error?: string | null
          message?: string | null
        }
        if (action === "codex_device_login" && attempt !== deviceAttempt.current) {
          authWindow?.close()
          return "failed"
        }
        if (!response.ok || payload.ok === false) {
          // A person reads a sentence, never `codex_bundled_runtime_unavailable`
          // (R3 F6), and reads it in their own language: the sentence is chosen
          // by the route's code, not copied from its English `message`.
          const reasonKey = codevalancheCodexAuthFailureKey(payload.error)
          authRequestError = settingsT(reasonKey ?? "settings.dialog.couldNotUpdateCodexSignIn")
          authWindow?.close()
          if (action !== "codex_logout") throw new CodevalancheCodexSignInRequestError(reasonKey)
        } else if (action === "codex_device_login") {
          const challenge = codexDeviceChallenge(payload)
          if (!challenge) throw new CodevalancheCodexSignInRequestError(codevalancheCodexAuthFailureKey(payload.error))
          setDeviceNotice({ profile: settingsProfileKey, message: settingsMessage("settings.dialog.codexDeviceInstructions", challenge) })
          if (authWindow) authWindow.location.href = challenge.url
          else window.open(challenge.url, "_blank", "noopener,noreferrer")
        } else {
          if (action === "codex_logout") {
            activationIntent = resolveCodevalancheDesktopCodexActivationIntent(action, payload)
            if (activationIntent === "logout") authRequestError = settingsT("settings.dialog.codexAuthSignOutFailed")
          }
          if (payload.authUrl && /^https:\/\/auth\.openai\.com\/oauth\/authorize\?/.test(payload.authUrl)) {
            if (authWindow) {
              authWindow.location.href = payload.authUrl
            } else {
              window.open(payload.authUrl, "_blank", "noopener,noreferrer")
            }
          } else if (authWindow) {
            authWindow.close()
          }
          // A sign-in that OPENED is good news, not "Settings operation
          // failed" (R3 F6). It stays up while the poll below waits for the
          // browser, and is replaced by the outcome when the poll answers.
          if (shouldOpenCodevalancheDesktopCodexAuthWindow(action)) {
            setDesktopSettingsNotice(settingsMessage("settings.dialog.codexFinishSigningInInBrowser"))
          }
        }
      }
      const refreshed = shouldPollCodevalancheDesktopCodexAuthAction(action)
        ? await pollCodevalancheDesktopCodexSettingsUntilAuthenticated()
        : await fetchCodevalancheDesktopSettings()
      if (action === "codex_device_login" && attempt !== deviceAttempt.current) return "failed"
      const settled = activationIntent ? await persistCodevalancheDesktopCodexActivation(refreshed, activationIntent) : refreshed
      setDesktopSettingsResult(settled)
      if (settled.ok) publishCodevalancheDesktopSettingsChanged(true)
      if (!settled.ok) {
        setDesktopSettingsError(settled.error ? technicalSettingsError(settled.error) : settingsMessage("settings.dialog.codexProviderSyncFailed"))
      } else if (authRequestError) {
        setDesktopSettingsError(settingsMessage("settings.dialog.authrequesterrorCodexExecutionWasDisabledInCodevalancheSettings", { authRequestError: authRequestError }))
      } else if (action === "codex_logout") {
        outcome = "completed"
        setDesktopSettingsNotice(settingsMessage("settings.plugins.connector.disconnected", { name: "Codex" }))
      } else if (action === "codex_refresh") {
        outcome = "completed"
        setDesktopSettingsNotice(settingsMessage("settings.dialog.codexStatusRefreshedYourProviderSettingWasNot"))
      } else if (action === "codex_enable" && isCodevalancheDesktopCodexProviderReady(settled)) {
        outcome = "completed"
        setDesktopSettingsNotice(settingsMessage("settings.dialog.codexIsEnabledInCodevalanche"))
      } else if (!isCodevalancheDesktopCodexRuntimeAuthenticated(settled)) {
        outcome = "pending"
        setDesktopSettingsNotice(settingsMessage("settings.dialog.codexSignInIsStillPendingTheProvider"))
      } else if (isCodevalancheDesktopCodexProviderReady(settled)) {
        outcome = "completed"
        setDesktopSettingsNotice(settingsMessage("settings.dialog.codexIsConnected"))
      } else {
        outcome = "completed"
        setDesktopSettingsNotice(technicalSettingsError(formatCodevalancheDesktopCodexAuthenticatedButUnavailableNotice(settled)))
      }
    } catch (error) {
      authWindow?.close()
      if (action === "codex_device_login" && attempt !== deviceAttempt.current) return "failed"
      if (error instanceof CodevalancheCodexSignInRequestError) {
        // A refusal with a sentence of its own is shown with it; any other
        // code is the plain "could not" line (R3 F6).
        setDesktopSettingsError(error.reasonKey
          ? settingsMessage("settings.dialog.codexSignInDidNotStart", { reason: settingsT(error.reasonKey) })
          : settingsMessage("settings.dialog.couldNotUpdateCodexSignIn"))
      } else {
        setDesktopSettingsError(error instanceof Error ? technicalSettingsError(error.message) : settingsMessage("settings.dialog.couldNotUpdateCodexSignIn"))
      }
    } finally {
      if (attempt === deviceAttempt.current) {
        setDeviceNotice(null)
        setIsDesktopSettingsSaving(false)
      }
    }
    return outcome
  }
  async function persistCodevalancheDesktopCodexActivation(
    result: CodevalancheDesktopSettingsClientResult,
    intent: CodevalancheDesktopSubscriptionActivationIntent,
  ): Promise<CodevalancheDesktopSettingsClientResult> {
    const decision = resolveCodevalancheDesktopSubscriptionActivation({
      intent,
      runtimeAuthenticated: isCodevalancheDesktopCodexRuntimeAuthenticated(result),
    })
    const mutation = resolveCodevalancheDesktopSubscriptionSettingsMutation({
      activation: decision,
      settingsAuthorityAvailable: result.ok && result.writable && result.error === null,
      currentlyEnabled: isCodevalancheDesktopCodexProviderEnabled(result),
      currentActivation: result.settings.providers.find((provider) => provider.providerId === "codex")?.activation,
    })
    if (mutation.kind === "preserve") return result
    if (mutation.kind === "blocked") {
      return buildCodevalancheDesktopCodexActivationFailure(result, "codevalanche_desktop_settings_unavailable")
    }
    const enabled = mutation.enabled
    const nextSettings = buildCodevalancheDesktopSettingsWithProviderPatch(result, "codex", {
      enabled,
      activation: mutation.activation,
    })
    const saved = await saveDesktopSettingsSnapshot(nextSettings, result)
    if (!saved.ok) return saved
    // Re-read after the write so the UI only says "connected" from the actual
    // post-save Settings + runtime readiness projection.
    const confirmed = await fetchCodevalancheDesktopSettings()
    if (!confirmed.ok || isCodevalancheDesktopCodexProviderEnabled(confirmed) !== enabled) {
      return buildCodevalancheDesktopCodexActivationFailure(
        confirmed,
        enabled ? "codex_provider_enable_not_persisted" : "codex_provider_disable_not_persisted",
      )
    }
    return confirmed
  }
  return (
    <Dialog open={input.open} onOpenChange={input.onOpenChange}>
      <DialogContent
        closeLabel={settingsT("common.close")}
        showCloseButton={false}
        data-testid={PLAYLIST_TEST_IDS.settingsDialog}
        aria-describedby={undefined}
        onEscapeKeyDown={keepCodevalancheSettingsOpenForInlineEscape}
        onCloseAutoFocus={(event) => {
          if (handingOffToGuide.current) {
            event.preventDefault()
            return
          }
          const returnTarget = input.returnFocusRef.current
          if (!returnTarget?.isConnected) return
          event.preventDefault()
          returnTarget.focus()
        }}
        className={`flex ${PLATFORM_DIALOG_WINDOW_SIZE_CLASS} flex-col gap-0 overflow-hidden rounded-2xl p-0`}
      >
        <DialogTitle className="sr-only">{settingsT("settings.dialog.settings")}</DialogTitle>
        {isCodevalancheDesktopSettingsFileDamaged(desktopSettingsResult) || damagedSettingsRestore.state === "restored" ? (
          <CodevalancheDamagedSettingsNoticeView
            state={damagedSettingsRestore.state}
            onRestore={damagedSettingsRestore.restore}
            backupFileName={damagedSettingsRestore.backupFileName}
            onDismiss={damagedSettingsRestore.dismiss}
          />
        ) : null}
        {pageError ? (
          <div className="shrink-0 border-b border-[var(--cv-border-subtle)] px-4 py-3 text-platform-caption text-[var(--cv-danger)]">
            {pageError}
          </div>
        ) : null}
        <CodevalancheDesktopSettingsPanel
          preferenceFeedback={desktopPreferenceFeedback}
          voiceModelId={input.selectedChatModelId}
          key={input.open ? "settings-open" : "settings-closed"}
          activeSection={activeSection}
          workspaces={input.workspaces}
          onSectionChange={setActiveSection}
          onClose={handleClose}
          workspaceId={settingsScope.workspaceId}
          workspaceName={settingsScope.workspaceName}
          workspaceRoot={settingsScope.workspaceRoot}
          projectId={input.projectId}
          boundProjectId={input.boundProjectId}
          result={desktopSettingsResult}
          isLoading={isDesktopSettingsLoading}
          isSaving={isDesktopSettingsSaving}
          error={desktopSettingsErrorView?.sentence ?? null}
          errorDetail={desktopSettingsErrorView?.detail ?? null}
          notice={input.open && deviceNotice && deviceNotice.profile === settingsProfileKey ? translateCodevalancheSettingsMessage(deviceNotice.message)
            : desktopSettingsNotice ? translateCodevalancheSettingsMessage(desktopSettingsNotice) : null}
          onProviderSave={handleDesktopProviderSettingsSave}
          connectionsProfileKey={settingsProfileKey}
          onProviderOrderChange={handleDesktopProviderOrderChange}
          onModelFavoritesChange={handleDesktopModelFavoritesChange}
          onProviderConnect={(providerId, action) => handleDesktopProviderConnect(providerId, action)}
          onRetrySettings={publishCodevalancheDesktopSettingsChanged}
          onNotificationsChange={(next) => void handleDesktopNotificationsChange(next)}
          onComposerChange={(next) => void handleDesktopComposerChange(next)}
          onTerminalChange={(next) => void handleDesktopTerminalChange(next)}
          onDiffChange={(next) => void handleDesktopDiffChange(next)}
          onGitChange={(next) => void handleDesktopGitChange(next)}
          onLocalizationChange={(next) => void handleDesktopLocalizationChange(next)}
          onPowerChange={(next) => void handleDesktopPowerChange(next)}
          onQuickAskChange={(next) => void handleDesktopQuickAskChange(next)}
          onComputerUseChange={(next) => void handleDesktopComputerUseChange(next)}
          onBrowserChange={(next) => void handleDesktopBrowserChange(next)}
          onCompanionChange={(next) => void handleDesktopCompanionChange(next)}
          onArchiveChange={handleDesktopArchiveChange}
          onVoiceChange={(next) => void handleDesktopVoiceChange(next)}
          onUpdatesChange={(next) => void handleDesktopUpdatesChange(next)}
          onCliAutoUpdateChange={(enabled) => void handleDesktopCliAutoUpdateChange(enabled)}
          onProfileChange={(next) => handleDesktopProfileChange(next)}
          onSettingsRestore={handleDesktopSettingsRestore}
        />
      </DialogContent>
    </Dialog>
  )
}
