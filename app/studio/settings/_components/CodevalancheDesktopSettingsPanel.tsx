"use client"
import { PLAYLIST_TEST_IDS } from "@/components/ui/test-ids"
import { DictationWordsButton } from "@/app/studio/_components/DictationWordsDialog"
import { CodevalancheRecipesSection } from "@/app/studio/_components/CodevalancheRecipes"
import { CodevalancheDesktopSettingsProjectsSection } from "./CodevalancheDesktopSettingsProjectsSection"
import { TransientPanel } from "@/components/ui/transient-panel"
import { LoadingState, EmptyState, ErrorState } from "@/components/ui/screen-states"

import { CodevalancheSupabaseSection } from "./CodevalancheSupabaseSection.tsx"
import { SearchField } from "@/components/ui/search-field"
import { buildCodevalancheDesktopSettingsProfileKey } from "@/lib/desktop/settings/codevalancheDesktopSettingsValidatedSnapshot"
import { readCodevalancheDesktopModeFromGlobal } from "@/lib/desktop/codevalancheDesktopModeClient"
import { isCodevalancheComputerUseUnsupportedOnDesktop } from "./codevalancheDesktopComputerUseSettingsModel.ts"
import { SettingsNavigationScroll } from "./SettingsNavigationScroll"
import { CodevalancheSettingsSaveFeedback } from "./CodevalancheSettingsSaveFeedback"
import {
  buildCodevalancheDesktopSettingsNavigation,
  buildCodevalancheDesktopSettingsSubTabs,
  CODEVALANCHE_SETTINGS_SECTIONS_WITH_RESTORABLE_PREFERENCES,
  isCodevalancheDesktopDeferredSettingsSection,
  isCodevalanchePhoneCompanionSettingsSection,
  rememberCodevalancheDesktopSettingsSection,
} from "./codevalancheDesktopSettingsNavigation"
import remoteDefaults from "@/lib/desktop/codevalancheFeatureFlagDefaults.json"
import { useCodevalanchePhoneCompanionEnabled } from "@/app/studio/_components/useCodevalanchePhoneCompanionFeature"
import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from "react"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import type { CodevalancheDesktopSettingsPanelSharedProps } from "./codevalancheDesktopSettingsPanelTypes"
import {
  CodevalancheDesktopSettingsSectionActivityProvider,
} from "./codevalancheDesktopSettingsSectionActivity"

/**
 * Lot 4 / 4D.4 — the deferred sections, actually deferred.
 *
 * These seven were `import`ed statically while the panel wrapped them in a
 * `<Suspense>` that therefore deferred nothing: the whole Settings chunk was
 * downloaded, parsed and evaluated before the dialog could paint, and Local AI
 * alone is a 1 700-line section with its own catalog, job cards and runtime
 * knobs. `lazy` is what makes the existing boundary mean something — the element
 * is still created on every render, which costs nothing, and the module is
 * fetched the first time the section is actually rendered.
 *
 * They stay loaded afterwards. The point is not to unload a visited section (see
 * `codevalancheDesktopSettingsSectionActivity.tsx` for why it stays MOUNTED); the
 * point is that a user who opens Settings to change a theme never pays for the
 * six sections they did not open.
 *
 * Anything added here must not ALSO be imported statically above: one static
 * import puts the module back into the eager graph and silently undoes the
 * split, which is what
 * `tests/codevalanche-desktop-settings-section-deferral.test.mts` guards.
 */
const CodevalancheProfileSettingsPanel = lazy(() => import("./CodevalancheProfileSettingsPanel")
  .then((module) => ({ default: module.CodevalancheProfileSettingsPanel })))
const CodevalancheExportLogsSection = lazy(() => import("./export-logs/CodevalancheExportLogsSection").then(module => ({ default: module.CodevalancheExportLogsSection })))
const CodevalancheProvideFeedbackPanel = lazy(() => import("./feedback/CodevalancheProvideFeedbackPanel")
  .then((module) => ({ default: module.CodevalancheProvideFeedbackPanel })))
const CodevalancheDesktopSetupGuideSection = lazy(() => import("./CodevalancheDesktopSetupGuideSection")
  .then((module) => ({ default: module.CodevalancheDesktopSetupGuideSection })))
const AiProviderFamiliesSection = lazy(() => import("./AiProviderFamiliesSection")
  .then((module) => ({ default: module.AiProviderFamiliesSection })))
const AiProviderModelFavoritesSection = lazy(() => import("./AiProviderModelFavoritesSection")
  .then((module) => ({ default: module.AiProviderModelFavoritesSection })))
const YourAisLocalModels = lazy(() => import("./YourAisLocalModels")
  .then((module) => ({ default: module.YourAisLocalModels })))
const CodevalancheDesktopSettingsVoiceSection = lazy(() => import("./CodevalancheDesktopSettingsVoiceSection")
  .then((module) => ({ default: module.CodevalancheDesktopSettingsVoiceSection })))
const CodevalancheDesktopAboutReleaseHistory = lazy(() => import("./CodevalancheDesktopAboutReleaseHistory")
  .then((module) => ({ default: module.CodevalancheDesktopAboutReleaseHistory })))
import { CodevalancheAppearanceSettingsPanel } from "./CodevalancheAppearanceSettingsPanel"
import { CodevalancheSettingsSectionSkeleton } from "@/app/_components/CodevalancheLoadingSkeletons"
import { isCodevalancheRealAccountSession } from "@/lib/codevalanche/session/codevalancheAccountSession"
import { CodevalancheKeyboardShortcutsPanel } from "./CodevalancheKeyboardShortcutsPanel"
import {
  codevalancheProfilePayloadMatchesSubject,
  type CodevalancheProfileApiPayload,
} from "@/lib/ai-usage/codevalancheProfileApi"
import { X } from "@/components/ui/icons"
import type { CodevalancheSession } from "@/lib/codevalanche/session/useCodevalancheSession.ts"
import { useCodevalancheSettingsPanelSession } from "@/lib/browser-remote/browserRemoteSettingsSession"
import {
  normalizeCodevalancheDesktopCompanionSettings,
} from "@/lib/contracts/settings/codevalancheDesktopCompanionSettingsContract.ts"
import {
  buildCodevalancheProfileRequestPath,
  type CodevalancheProfileIdentity,
} from "@/app/studio/_components/codevalancheProfileSettingsModel.ts"
import {
  buildCodevalancheDesktopSettingsPanelModel,
  codevalancheDesktopSettingsFavoritesShown,
  type CodevalancheDesktopCodexAuthAction,
  type CodevalancheDesktopSettingsSection,
} from "@/app/studio/_components/codevalancheDesktopSettingsPanelModel"
import { Button } from "@/components/ui/button"
import { SegmentedControl } from "@/components/ui/segmented-control"
import { cn } from "@/lib/utils"
import { isCodevalancheDesktopPowerSurfaceAvailable } from "@/lib/desktop/codevalancheDesktopPowerClient"
import type { settingsClient } from "@/lib/desktop/settings/index.ts"
import {
  normalizeCodevalancheDesktopComposerSettings,
  normalizeCodevalancheDesktopDiffSettings,
  normalizeCodevalancheDesktopGitSettings,
  normalizeCodevalancheDesktopPowerSettings,
  normalizeCodevalancheDesktopComputerUseSettings,
  normalizeCodevalancheDesktopBrowserSettings,
  normalizeCodevalancheNotificationSettings,
  normalizeCodevalancheDesktopProfileSettings,
  normalizeCodevalancheDesktopTerminalSettings,
  resolveCodevalancheDesktopAccountProfile,
  updateCodevalancheDesktopAccountProfile,
} from "@/lib/desktop/codevalancheDesktopSettings"
import {
  normalizeCodevalancheDesktopLocalizationSettings,
} from "@/lib/desktop/localization/index.ts"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
import { CodevalancheDesktopSettingsPowerSection } from "./CodevalancheDesktopSettingsPowerSection"
import { CodevalancheDesktopSettingsLimitsSection } from "./CodevalancheDesktopSettingsLimitsSection"
import { CodevalancheDesktopSettingsComputerUseSection } from "./CodevalancheDesktopSettingsComputerUseSection"
import { CodevalancheDesktopSettingsBrowserSection } from "./CodevalancheDesktopSettingsBrowserSection"
import { CodevalancheDesktopSettingsPluginsSection } from "./CodevalancheDesktopSettingsPluginsSection"
import { CodevalancheDesktopSettingsCompanionSection } from "./CodevalancheDesktopSettingsCompanionSection"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"
import { CodevalancheLogoutConfirmDialog } from "@/app/studio/_components/CodevalancheLogoutConfirmDialog"
import { CodevalancheStudioPanelBoundary } from "@/app/studio/_components/CodevalancheStudioPanelBoundary"
import { CodevalancheDesktopSettingsGeneralSection } from "./CodevalancheDesktopSettingsGeneralSection"
import { CodevalancheDesktopSettingsSourceControlSection } from "./CodevalancheDesktopSettingsTerminalSection"
import { CodevalancheDesktopSettingsActivityInboxSection } from "./CodevalancheDesktopSettingsActivityInboxSection"
import { CodevalancheAppArchiveSection } from "./CodevalancheAppArchiveSection"
import {
  normalizeCodevalancheDesktopArchiveSettings,
} from "@/lib/desktop/settings/index.ts"
import { CodevalancheDesktopMobileBridgeSection } from "./CodevalancheDesktopMobileBridgeSection"
import { CodevalancheDesktopWebRemoteSection } from "./CodevalancheDesktopWebRemoteSection"
const CodevalancheRemotePcsSection = lazy(() => import("./CodevalancheRemotePcsSection").then(m => ({ default: m.CodevalancheRemotePcsSection })))
import { useCodevalancheRemotePcs } from "@/lib/desktop/useCodevalancheRemotePcs"
import { CodevalancheDesktopImportSection } from "./CodevalancheDesktopImportSection"
import {
  CodevalancheDesktopUpdateDownloadCard,
} from "./CodevalancheDesktopSettingsSections"
import { CodevalancheDesktopSettingsCliAutoUpdateSwitch, CodevalancheDesktopSettingsUpdatesSection } from "./CodevalancheDesktopSettingsUpdatesSection"
import {
  isCodevalancheDesktopAutomaticCliUpdateEnabled,
  normalizeCodevalancheDesktopUpdateSettings,
} from "@/lib/desktop/updates/codevalancheDesktopUpdateAutoDownload"
import { CodevalancheDesktopSettingsRestoreDefaultsSection } from "./CodevalancheDesktopSettingsRestoreDefaultsSection"
import type { CodevalancheDesktopReleaseHistoryView } from "./CodevalancheDesktopAboutReleaseHistory"
import type { CodevalancheDesktopReleaseHistoryApiResult } from "@/lib/desktop/codevalancheDesktopReleaseHistoryApiContract.ts"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization";
import { localizeCodevalancheDesktopSettingsFailure, readCodevalancheFailureTechnicalText } from "./codevalancheDesktopSettingsFailure.ts"
import { SETTINGS_PAGE_CLASS, SETTINGS_PAGE_TITLE_CLASS, SETTINGS_WINDOW_HEADER_CLASS } from "@/lib/ui/settings-layout-styles"
import { codevalancheSettingsPreferenceScope, isBrowserRemoteSettingsPolicy, isCodevalancheSettingsSectionAllowed, resolveCodevalancheSettingsSection } from "@/lib/browser-remote/browserRemoteSettingsPolicy"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts";

export type { CodevalancheDesktopCodexAuthAction, CodevalancheDesktopSettingsSection }

/**
 * The ghost a deferred settings tab shows while its chunk is still arriving.
 *
 * It used to be one centred line of text in a 160 px empty box. The box was
 * honest that something was happening and silent about WHAT, and the tab then
 * jumped from a centred word to a heading plus a column of rows. The section
 * skeleton keeps the same min-height and draws that shape instead, so the
 * arriving section replaces bones with content in place.
 *
 * The label is still the localized `Loading <section> settings` string — it is
 * now announced once, from the skeleton region, rather than rendered as the
 * only visible content.
 */
export function CodevalancheDesktopSettingsSectionLoading(input: { readonly label: string }) {
  return (
    <LoadingState label={`${settingsT("common.loading")}${input.label} ${settingsT("settings.navigation.settings")}`}><CodevalancheSettingsSectionSkeleton
      label={`${settingsT("common.loading")}${input.label} ${settingsT("settings.navigation.settings")}`}
      rows={3}
    /></LoadingState>
  )
}

function CodevalancheDesktopDeferredSettingsSection(input: {
  readonly section: CodevalancheDesktopSettingsSection
  readonly label: string
  readonly active: boolean
  readonly mounted: boolean
  readonly children: ReactNode
}) {
  if (!input.mounted) return null
  return (
    <div
      id={`codevalanche-settings-panel-${input.section}`}
      data-settings-section={input.section}
      hidden={!input.active}
      inert={input.active ? undefined : true}
      aria-hidden={input.active ? undefined : true}
      aria-labelledby={`codevalanche-settings-tab-${input.section}`}
      tabIndex={input.active ? -1 : undefined}
    >
      {/*
        4D.1: the section stays mounted so its form state, expanded rows, scroll
        position and focus survive a tab switch — and it is told it is hidden so
        it can stop OBSERVING. Before this, every section ever visited kept its
        polls armed for the rest of the dialog's life, so the request rate grew
        with every visit.
      */}
      <CodevalancheDesktopSettingsSectionActivityProvider active={input.active}>
        <Suspense fallback={<CodevalancheDesktopSettingsSectionLoading label={input.label} />}>
          {input.children}
        </Suspense>
      </CodevalancheDesktopSettingsSectionActivityProvider>
    </div>
  )
}

export function CodevalancheDesktopSettingsPanel(input: CodevalancheDesktopSettingsPanelSharedProps & {
  /**
   * The project About names, and `null` when no project is open.
   *
   * Settings is application-scoped: only the About section's project row and
   * Safe Reset's optional "also remove this project" line read these, and both
   * already render nothing without a project.
   */
  workspaceId: string | null
  workspaceName: string | null
}) {
  const settingsError = localizeCodevalancheDesktopSettingsFailure(input.error)
  // Only the owner on the desktop can authorize another device.
  const browserSettings = isBrowserRemoteSettingsPolicy(input.sectionPolicy)
  const phoneCompanionEnabled = useCodevalanchePhoneCompanionEnabled({ read: !browserSettings })
  const webRemoteEnabled = !browserSettings && remoteDefaults.webRemote === true
  // Several PCs: Connections also holds Computers, on its own switch.
  const remotePcsEnabled = useCodevalancheRemotePcs().enabled === true && !browserSettings
  const requestedSection = resolveCodevalancheSettingsSection(input.activeSection, input.sectionPolicy)
  const sectionScrollRef = useRef<HTMLElement>(null)
  // Every page starts at its top, wherever the last one was left.
  useEffect(() => { sectionScrollRef.current?.scrollTo({ top: 0 }) }, [requestedSection])
  // Owner, 11 Nov 2026: "Local models" is a page of "Your AIs", not a menu of
  // its own. Every link that still asks for it (first-run guide, the composer's
  // "fix it", an empty model list, a saved address) opens "Your AIs" on it.
  const localModelsRequested = requestedSection === "localAi"
  const activeSection = !phoneCompanionEnabled && !webRemoteEnabled && !remotePcsEnabled && isCodevalanchePhoneCompanionSettingsSection(requestedSection)
    ? "general"
    : localModelsRequested ? "providers" : requestedSection
  // The canonical localization runtime is the only locale store. Descendant
  // Settings helpers read its current translator during this subscribed render.
  useCodevalancheLocalization()
  const { session, isLoading: isSessionLoading } = useCodevalancheSettingsPanelSession(browserSettings)
  const [isLogoutConfirmOpen, setIsLogoutConfirmOpen] = useState(false)
  const [retainedProfilePayload, setRetainedProfilePayload] = useState<CodevalancheProfileApiPayload | null>(null)
  const [profileResource, setProfileResource] = useState<
    | { readonly state: "idle" | "loading" }
    | { readonly state: "ready"; readonly payload: CodevalancheProfileApiPayload }
    | { readonly state: "error"; readonly message: string }
  >({ state: "idle" })
  const [profileRequestVersion, setProfileRequestVersion] = useState(0)
  const [releaseHistoryView, setReleaseHistoryView] = useState<CodevalancheDesktopReleaseHistoryView>("about")
  // About only needs the installed version: the release notes themselves are the site's page (owner, 30 Oct 2026).
  const [currentAppVersion, setCurrentAppVersion] = useState("")
  const [mountedDeferredSections, setMountedDeferredSections] = useState<
    ReadonlySet<CodevalancheDesktopSettingsSection>
  >(() => rememberCodevalancheDesktopSettingsSection(new Set(), activeSection))

  useEffect(() => {
    setMountedDeferredSections((current) =>
      rememberCodevalancheDesktopSettingsSection(current, activeSection),
    )
  }, [activeSection])

  useEffect(() => {
    if (activeSection !== "profile") return
    const abortController = new AbortController()
    setProfileResource({ state: "loading" })
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"
    void requestCodevalancheRoute(buildCodevalancheProfileRequestPath(timeZone), { cache: "no-store", signal: abortController.signal })
      .then(async (response) => {
        const body = await response.json().catch(() => ({})) as {
          ok?: boolean
          profile?: CodevalancheProfileApiPayload
          error?: string
        }
        // Lot G — G1 (UI-14): the reader's words. A thrown English message used to replace
        // the localized fallback in the catch; the server's own `error` is English too.
        if (abortController.signal.aborted) return
        if (!response.ok || body.ok !== true || !body.profile) {
          setProfileResource({ state: "error", message: settingsT("settings.navigation.couldNotReadProfileActivity") })
          return
        }
        if (!session || !codevalancheProfilePayloadMatchesSubject(body.profile, session)) {
          setProfileResource({ state: "error", message: settingsT("settings.navigation.profileActivityMismatch") })
          return
        }
        setRetainedProfilePayload(body.profile)
        setProfileResource({ state: "ready", payload: body.profile })
      })
      .catch(() => {
        if (abortController.signal.aborted) return
        setProfileResource({ state: "error", message: settingsT("settings.navigation.couldNotReadProfileActivity") }) // Lot G — G1 (UI-14)
      })
    return () => abortController.abort()
  }, [activeSection, profileRequestVersion, session?.tenantId, session?.userId])

  useEffect(() => {
    if (activeSection !== "about") return
    const abortController = new AbortController()
    setReleaseHistoryView("about")
    void requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche-desktop/release-history"), { cache: "no-store", signal: abortController.signal })
      .then(async (response) => {
        const body = await response.json().catch(() => null) as CodevalancheDesktopReleaseHistoryApiResult | null
        if (response.ok && body?.ok === true && body.currentVersion) setCurrentAppVersion(body.displayVersion || body.currentVersion)
      })
      .catch(() => undefined)
    return () => abortController.abort()
  }, [activeSection])

  const currentProfilePayload = (profileResource.state === "ready" ? profileResource.payload : retainedProfilePayload)
    && session
    && codevalancheProfilePayloadMatchesSubject(profileResource.state === "ready" ? profileResource.payload : retainedProfilePayload!, session)
    ? (profileResource.state === "ready" ? profileResource.payload : retainedProfilePayload)
    : null
  const model = input.result
    ? buildCodevalancheDesktopSettingsPanelModel(input.result)
    : null
  const [settingsSearchQuery, setSettingsSearchQuery] = useState("")
  const [powerSurfaceAvailable, setPowerSurfaceAvailable] = useState(false)
  useEffect(() => {
    setPowerSurfaceAvailable(isCodevalancheDesktopPowerSurfaceAvailable())
  }, [])
  const { navGroups, activeNavId, activeSectionLabel, normalizedSettingsSearchQuery, visibleSearchEntries } = buildCodevalancheDesktopSettingsNavigation({ ...input, activeSection, phoneCompanionEnabled, webRemoteEnabled, remotePcsEnabled }, settingsSearchQuery)

  function handleSectionSelect(section: CodevalancheDesktopSettingsSection) {
    if (!isCodevalancheSettingsSectionAllowed(section, input.sectionPolicy)) return
    setMountedDeferredSections((current) => rememberCodevalancheDesktopSettingsSection(current, section))
    input.onSectionChange(section)
  }

  function handleSearchEntrySelect(section: CodevalancheDesktopSettingsSection) {
    handleSectionSelect(section)
    setSettingsSearchQuery("")
  }

  const subTabs = buildCodevalancheDesktopSettingsSubTabs(activeNavId, input.sectionPolicy)
  const activeSubTabValue: CodevalancheDesktopSettingsSection =
    activeSection === "power" ? "activityInbox" : activeSection

  return (
    <div className={cn(
      "codevalanche-desktop-settings-panel [&_.max-w-md]:max-w-[calc(var(--cv-u)*448)] grid h-full min-h-0 grid-cols-1 overflow-hidden bg-[var(--cv-surface)] sm:grid-cols-[calc(var(--cv-u)*224)_minmax(0,1fr)]",
      input.onClose ? "grid-rows-[auto_minmax(0,40%)_minmax(0,1fr)] sm:grid-rows-[auto_minmax(0,1fr)]" : "grid-rows-[minmax(0,40%)_minmax(0,1fr)] sm:grid-rows-1",
    )}>
      {input.onClose ? (
        <header className={SETTINGS_WINDOW_HEADER_CLASS}>
          <span aria-hidden className="text-platform-body font-semibold">{settingsT("settings.dialog.settings")}</span>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={settingsT("settings.common.backToStudio")}
            data-testid={PLAYLIST_TEST_IDS.settingsBack}
            title={settingsT("settings.common.backToStudio")}
            onClick={input.onClose}
          >
            <X className="size-[var(--cv-icon)]" aria-hidden />
          </Button>
        </header>
      ) : null}
          <nav
            aria-label={settingsT("settings.navigation.settingsSections")}
            className="flex min-h-0 flex-col border-b border-[color-mix(in_srgb,var(--cv-border-subtle)_70%,transparent)] bg-[color-mix(in_srgb,var(--cv-surface-raised)_55%,var(--cv-surface))] px-3 py-3 [@media(max-height:700px)]:py-2 sm:border-b-0 sm:border-r"
          >
            <div className="relative z-40 mb-3 [@media(max-height:700px)]:mb-2">
              <SearchField
                aria-label={settingsT("settings.common.searchSettings")}
                value={settingsSearchQuery}
                onValueChange={setSettingsSearchQuery}
                placeholder={settingsT("settings.navigation.search.placeholder")}
              />
            {normalizedSettingsSearchQuery ? (
              <CodevalancheStudioPanelBoundary name="settings-search" resetKey={settingsSearchQuery}><TransientPanel onDismiss={()=>setSettingsSearchQuery("")}><div className="cv-menu-surface cv-surface-enter absolute left-0 right-0 top-12 z-50 max-h-[390px] overflow-y-auto rounded-[var(--cv-radius-panel)] border border-[var(--cv-border)] bg-[var(--cv-surface)] p-2 shadow-[var(--cv-elevation-floating)]">
                {visibleSearchEntries.length > 0 ? (
                  visibleSearchEntries.map((entry) => {
                    const Icon = entry.icon
                    return (
                      <Button variant="native" size="unstyled"
                        key={entry.id}
                        type="button"
                        onClick={() => handleSearchEntrySelect(entry.section)}
                        className={cn(
                          "flex w-full items-center gap-3 rounded-[var(--cv-radius-control)] px-3 py-2 text-left ui-hover-surface",
                          PLATFORM_FOCUS_RING_INSET_CLASS,
                        )}
                      >
                        <Icon className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
                        <span className="min-w-0">
                          <span className="block truncate text-platform-caption font-semibold text-[var(--cv-fg)]">
                            {entry.label}
                          </span>
                        </span>
                      </Button>
                    )
                  })
                ) : (
                  <EmptyState message={settingsT("settings.navigation.noSettingsMatchThatSearch")} actionLabel={settingsT("common.back")} onAction={() => setSettingsSearchQuery("")} />
                )}
              </div></TransientPanel></CodevalancheStudioPanelBoundary>
            ) : null}
            </div>
            <SettingsNavigationScroll>
              {navGroups.map((group) => (
                <div key={group.label} className="space-y-0.5">
                  <div className="px-3 pb-1.5 [@media(max-height:700px)]:pb-0.5 text-[11px] font-semibold uppercase tracking-[0.05em] text-[var(--cv-fg-muted)]">
                    {group.label}
                  </div>
                  {group.items.map((item) => {
                    const Icon = item.icon
                    const active = activeNavId === item.id
                    const deferredSectionMounted = isCodevalancheDesktopDeferredSettingsSection(item.id)
                      && (active || mountedDeferredSections.has(item.id))
                    return (
                      <Button variant="native" size="unstyled"
                        key={item.id}
                        id={`codevalanche-settings-tab-${item.id}`}
                        data-testid={PLAYLIST_TEST_IDS.settingsTab(item.id)}
                        type="button"
                        aria-current={active ? "page" : undefined}
                        aria-controls={deferredSectionMounted ? `codevalanche-settings-panel-${item.id}` : undefined}
                        onClick={() => handleSectionSelect(item.id)}
                        title={item.description}
                        className={cn(
                          "flex h-9 w-full items-center gap-2.5 rounded-[var(--cv-radius-control)] px-3 text-left transition-colors [@media(max-height:700px)]:h-7",
                          active
                            ? "bg-[var(--cv-surface-hover)] font-semibold text-[var(--cv-fg)]"
                            : "font-normal text-[var(--cv-fg-muted)] ui-hover-surface",
                          PLATFORM_FOCUS_RING_INSET_CLASS,
                        )}
                      >
                        <Icon className="size-[var(--cv-icon)] shrink-0" />
                        <span className="min-w-0 truncate text-platform-body">{item.label}</span>
                      </Button>
                    )
                  })}
                </div>
              ))}
            </SettingsNavigationScroll>
          </nav>
          <div className="flex min-h-0 min-w-0 flex-col">
          <section
            ref={sectionScrollRef}
            data-settings-scroll-region=""
            data-settings-preference-scope={input.sectionPolicy ? codevalancheSettingsPreferenceScope(activeSection, input.sectionPolicy) : undefined}
            aria-label={settingsT("settings.navigation.activesectionlabelSettings", { activeSectionLabel: activeSectionLabel })}
            className="relative min-h-0 flex-1 overflow-y-auto bg-[var(--cv-surface)] [scrollbar-gutter:stable]"
          >
            <div className="mx-auto max-w-[calc(var(--cv-u)*1160)] px-4 pb-8 pt-4 sm:px-6">
              {/* P17: a section that fails while drawing leaves Settings, its navigation and the other sections working. */}
              <CodevalancheStudioPanelBoundary name="settings-section" resetKey={activeSection}>
              {subTabs.length > 1 ? (
                <div className="mb-5">
                  <SegmentedControl
                    role="tablist"
                    ariaLabel={activeSectionLabel}
                    value={activeSubTabValue}
                    onValueChange={handleSectionSelect}
                    options={subTabs}
                    className="max-w-full flex-wrap"
                  />
                </div>
              ) : null}
              {activeSection === "general" && browserSettings ? input.browserGeneralContent ?? null : null}
              {activeSection === "general" && !browserSettings ? (
                <CodevalancheDesktopSettingsGeneralSection
                  model={model}
                  isLoading={input.isLoading}
                  isSaving={input.isSaving}
                  error={settingsError}
                  errorDetail={readCodevalancheFailureTechnicalText(input.errorDetail)}
                  session={session}
                  isSessionLoading={isSessionLoading}
                  onLogout={() => setIsLogoutConfirmOpen(true)}
                  notifications={
                    input.result ? normalizeCodevalancheNotificationSettings(input.result.settings.notifications) : null
                  }
                  canSaveNotifications={Boolean(model?.canSave)}
                  onRetrySettings={input.onRetrySettings}
                  onNotificationsChange={input.onNotificationsChange}
                  composer={
                    input.result ? normalizeCodevalancheDesktopComposerSettings(input.result.settings.composer) : null
                  }
                  onComposerChange={input.onComposerChange}
                  localization={
                    input.result
                      ? normalizeCodevalancheDesktopLocalizationSettings(input.result.settings.localization)
                      : null
                  }
                  onLocalizationChange={input.onLocalizationChange}
                  profile={
                    input.result ? normalizeCodevalancheDesktopProfileSettings(input.result.settings.profile) : null
                  }
                  canSaveProfile={Boolean(model?.canSave)}
                  onProfileChange={input.onProfileChange}
                  phoneCompanionEnabled={phoneCompanionEnabled}
                />
              ) : null}
              {activeSection === "appearance" ? (
                <CodevalancheAppearanceSettingsPanel platform={browserSettings ? "browser" : "desktop"} />
              ) : null}
              {/*
                The Git page also carries the integrated terminal's shell, as its
                own titled group: the separate Terminal page is gone (owner,
                17 Oct 2026). A browser viewer never sees the PC's shell.
              */}
              {activeSection === "sourceControl" ? (
                <CodevalancheDesktopSettingsSourceControlSection
                  settings={input.result
                    ? normalizeCodevalancheDesktopDiffSettings(input.result.settings.diff)
                    : null}
                  gitSettings={input.result
                    ? normalizeCodevalancheDesktopGitSettings(input.result.settings.git)
                    : null}
                  showTerminal={!browserSettings}
                  terminalSettings={input.result
                    ? normalizeCodevalancheDesktopTerminalSettings(input.result.settings.terminal)
                    : null}
                  onTerminalChange={input.onTerminalChange}
                  workspaceId={input.workspaceId}
                  workspaceName={input.workspaceName}
                  onGitChange={input.onGitChange}
                  isSaving={input.isSaving}
                  canSave={Boolean(model?.canSave)}
                  disabledReason={input.isLoading
                    ? null
                    : settingsError || settingsT("settings.navigation.secureSettingsStorageUnavailable")}
                  onRetry={input.onRetrySettings}
                  onChange={input.onDiffChange}
                />
              ) : null}
              {activeSection === "activityInbox" || activeSection === "power" ? (
                <div className="space-y-8">
                  <CodevalancheDesktopSettingsActivityInboxSection />
                  {!browserSettings && (powerSurfaceAvailable || activeSection === "power") ? (
                    <CodevalancheDesktopSettingsPowerSection
                      settings={normalizeCodevalancheDesktopPowerSettings(input.result?.settings.power)}
                      isSaving={input.isSaving}
                      canSave={Boolean(model?.canSave)}
                      disabledReason={settingsError}
                      onRetry={input.onRetrySettings}
                      onChange={input.onPowerChange}
                    />
                  ) : null}
                </div>
              ) : null}
              {activeSection === "connections" && (phoneCompanionEnabled || webRemoteEnabled || remotePcsEnabled) ? (
                <div className={SETTINGS_PAGE_CLASS}>
                  <h2 className={SETTINGS_PAGE_TITLE_CLASS}>{settingsT("settings.connections.title")}</h2>
                  {phoneCompanionEnabled && <CodevalancheDesktopMobileBridgeSection />}
                  {remotePcsEnabled && <CodevalancheRemotePcsSection />}
                  {webRemoteEnabled && <CodevalancheDesktopWebRemoteSection />}
                </div>
              ) : null}
              {activeSection === "limits" && isCodevalancheSettingsSectionAllowed("limits", input.sectionPolicy) ? (
                <CodevalancheDesktopSettingsLimitsSection />
              ) : null}
              {activeSection === "computerUse" ? (
                <CodevalancheDesktopSettingsComputerUseSection
                  settings={normalizeCodevalancheDesktopComputerUseSettings(
                    input.result?.settings.computerUse,
                  )}
                  isSaving={input.isSaving}
                  canSave={Boolean(model?.canSave)}
                  disabledReason={settingsError}
                  onRetry={input.onRetrySettings}
                  onChange={input.onComputerUseChange}
                />
              ) : null}
              {activeSection === "browser" ? (
                <CodevalancheDesktopSettingsBrowserSection
                  settings={normalizeCodevalancheDesktopBrowserSettings(input.result?.settings.browser)}
                  isSaving={input.isSaving}
                  canSave={Boolean(model?.canSave)}
                  disabledReason={settingsError}
                  onRetry={input.onRetrySettings}
                  onChange={input.onBrowserChange}
                />
              ) : null}
              {activeSection === "companion" ? (
                <CodevalancheDesktopSettingsCompanionSection
                  settings={normalizeCodevalancheDesktopCompanionSettings(
                    input.result?.settings.companion,
                  )}
                  isSaving={input.isSaving}
                  canSave={Boolean(model?.canSave)}
                  disabledReason={settingsError}
                  onRetry={input.onRetrySettings}
                  onChange={input.onCompanionChange}
                />
              ) : null}
              {activeSection === "plugins" ? (
                <CodevalancheDesktopSettingsPluginsSection
                  key={input.workspaceId ?? ""}
                  connectedServices={<CodevalancheSupabaseSection workspaceId={input.workspaceId} />}
                  workspaceId={input.workspaceId}
                  workspaceName={input.workspaceName}
                  onOpenComputerUse={() => handleSectionSelect("computerUse")}
                  onOpenBrowser={() => handleSectionSelect("browser")}
                  // Audit B, D2: the built-in rows show the REAL switches — the
                  // same settings the Computer Use and Browser pages render —
                  // and nothing when those settings have not loaded. The
                  // Browser has no switch any more (owner decision 2026-09-23):
                  // the agent may always use it, so its row reads On and links
                  // to Browser settings, where the per-site answers live.
                  builtinSettings={input.result?.settings ? {
                    // Linux 1.1.85.2: no host, so the row never reads On.
                    computerUse: normalizeCodevalancheDesktopComputerUseSettings(input.result.settings.computerUse).enabled
                      && !isCodevalancheComputerUseUnsupportedOnDesktop(readCodevalancheDesktopModeFromGlobal().platform),
                    browser: true,
                  } : null}
                />
              ) : null}
              {activeSection === "projects" ? (
                <CodevalancheDesktopSettingsProjectsSection workspaces={input.workspaces ?? []} selectedWorkspaceId={input.workspaceId} />
              ) : null}
              {activeSection === "recipes" ? <CodevalancheRecipesSection /> : null}
              {activeSection === "archive" ? (
                <CodevalancheAppArchiveSection
                  workspaces={input.workspaces ?? []}
                  archiveSettings={normalizeCodevalancheDesktopArchiveSettings(input.result?.settings.archive)}
                  isSaving={input.isSaving}
                  canSave={Boolean(model?.canSave)}
                  disabledReason={settingsError}
                  onArchiveSettingsChange={input.onArchiveChange}
                />
              ) : null}

              {activeSection === "import" ? (
                <CodevalancheDesktopImportSection canManage={Boolean(model?.canSave)} />
              ) : null}
              <CodevalancheDesktopDeferredSettingsSection
                section="profile"
                label={settingsT("settings.navigation.profile")}
                active={activeSection === "profile"}
                mounted={isCodevalancheSettingsSectionAllowed("profile", input.sectionPolicy) && (activeSection === "profile" || mountedDeferredSections.has("profile"))}
              >
                {profileResource.state === "error" && currentProfilePayload ? <ErrorState message={profileResource.message} retryLabel={settingsT("common.retry")} onRetry={() => setProfileRequestVersion(version => version + 1)} /> : null}
                <CodevalancheProfileSettingsPanel
                  snapshot={currentProfilePayload
                    ? currentProfilePayload.snapshot
                    : profileResource.state === "error"
                      ? { kind: "unavailable", reason: profileResource.message }
                      : { kind: "loading" }}
                  models={currentProfilePayload?.models}
                  insights={currentProfilePayload?.insights}
                  identity={resolveSettingsProfileIdentity(input.result, session, isSessionLoading)}
                  onRetry={() => setProfileRequestVersion((current) => current + 1)}
                  onIdentityChange={(next) => {
                    const profile = normalizeCodevalancheDesktopProfileSettings(input.result?.settings.profile)
                    if (!session || !isCodevalancheRealAccountSession(session)) {
                      return input.onProfileChange(normalizeCodevalancheDesktopProfileSettings({
                        ...profile,
                        fullName: next.displayName,
                        handle: next.handle,
                        avatarInitials: next.avatarInitials ?? "",
                        avatarImageDataUrl: next.avatarImageDataUrl ?? "",
                        avatarColorToken: next.avatarColorToken ?? "",
                        avatarUsesInitials: next.avatarUsesInitials === true,
                      }))
                    }
                    const current = resolveCodevalancheDesktopAccountProfile(profile, session)
                    return input.onProfileChange(updateCodevalancheDesktopAccountProfile(profile, session, {
                      ...current,
                      displayName: next.displayName,
                      handle: next.handle,
                      avatarInitials: next.avatarInitials ?? current.avatarInitials,
                      avatarImageDataUrl: next.avatarImageDataUrl ?? current.avatarImageDataUrl,
                      avatarColorToken: next.avatarColorToken ?? current.avatarColorToken,
                      avatarUsesInitials: next.avatarUsesInitials === true,
                    }))
                  }}
                />
              </CodevalancheDesktopDeferredSettingsSection>
              {activeSection === "shortcuts" ? (
                <CodevalancheKeyboardShortcutsPanel
                  quickAsk={input.onQuickAskChange ? {
                    settings: input.result?.settings.quickAsk,
                    heldByOtherApp: input.result?.quickAskShortcutHeld === true,
                    disabled: input.isSaving || !model?.canSave,
                    onChange: input.onQuickAskChange,
                  } : undefined}
                />
              ) : null}
              <CodevalancheDesktopDeferredSettingsSection
                section="providers"
                label={settingsT("settings.aiConnections.title")}
                active={activeSection === "providers"}
                mounted={isCodevalancheSettingsSectionAllowed("providers", input.sectionPolicy) && (activeSection === "providers" || mountedDeferredSections.has("providers"))}
              >
                <AiProviderFamiliesSection
                  favorites={<AiProviderModelFavoritesSection key={buildCodevalancheDesktopSettingsProfileKey(session) ?? "unresolved"}
                    preference={codevalancheDesktopSettingsFavoritesShown(input.result, input.isLoading)}
                    disabled={input.isLoading || input.isSaving || !input.result?.writable || !input.onModelFavoritesChange}
                    onChange={input.onModelFavoritesChange ?? (async () => false)} />}
                  runtimeInventory={input.result?.runtimeInventory}
                  settings={input.result?.settings ?? null}
                  model={model}
                  isLoading={input.isLoading}
                  isSaving={input.isSaving}
                  error={settingsError}
                  notice={input.notice}
                  onProviderSave={input.onProviderSave}
                  onProviderOrderChange={input.onProviderOrderChange}
                  onProviderConnect={input.onProviderConnect}
                  connectionsProfileKey={input.connectionsProfileKey}
                  onOpenAbout={() => handleSectionSelect("about")}
                  initialView={localModelsRequested ? "local" : null}
                  localContent={({ view, onViewChange }) => (
                    // Its own boundary: opening this side loads its code without blanking the rest of Your AIs.
                    <Suspense fallback={<CodevalancheDesktopSettingsSectionLoading label={settingsT("settings.localModels.title")} />}>
                      <YourAisLocalModels view={view} onViewChange={onViewChange} appDefaultModelId={input.result?.settings.defaultModelId ?? null}
                        favorites={{
                          preference: codevalancheDesktopSettingsFavoritesShown(input.result, input.isLoading),
                          disabled: input.isLoading || input.isSaving || !input.result?.writable || !input.onModelFavoritesChange,
                          onChange: input.onModelFavoritesChange ?? (async () => false),
                        }} />
                    </Suspense>
                  )}
                  automaticCliUpdates={isCodevalancheDesktopAutomaticCliUpdateEnabled(input.result?.settings.updates)}
                  cliAutoUpdateControl={input.onCliAutoUpdateChange ? (
                    <CodevalancheDesktopSettingsCliAutoUpdateSwitch
                      enabled={isCodevalancheDesktopAutomaticCliUpdateEnabled(input.result?.settings.updates)}
                      canSave={Boolean(model?.canSave)}
                      isSaving={input.isSaving}
                      onChange={input.onCliAutoUpdateChange}
                    />
                  ) : null}
                />
              </CodevalancheDesktopDeferredSettingsSection>
              <CodevalancheDesktopDeferredSettingsSection
                section="voice"
                label={settingsT("settings.voice.title")}
                active={activeSection === "voice"}
                mounted={isCodevalancheSettingsSectionAllowed("voice", input.sectionPolicy) && (activeSection === "voice" || mountedDeferredSections.has("voice"))}
              >
                <CodevalancheDesktopSettingsVoiceSection
                  modelId={input.voiceModelId}
                  dictionary={activeSection === "voice" && !isSessionLoading
                    ? <DictationWordsButton subject={session} workspaceId={input.workspaceId} /> : null}
                  // Normalized by the section itself; absent reads as the defaults.
                  voiceSettings={input.result?.settings.voice ?? null}
                  canSaveVoiceSettings={Boolean(model?.canSave) && !input.isSaving}
                  onVoiceSettingsChange={input.onVoiceChange}
                />
              </CodevalancheDesktopDeferredSettingsSection>
              <CodevalancheDesktopDeferredSettingsSection
                section="setupGuide"
                label={settingsT("settings.common.setupGuide")}
                active={activeSection === "setupGuide"}
                mounted={isCodevalancheSettingsSectionAllowed("setupGuide", input.sectionPolicy) && (activeSection === "setupGuide" || mountedDeferredSections.has("setupGuide"))}
              >
                <CodevalancheDesktopSetupGuideSection />
              </CodevalancheDesktopDeferredSettingsSection>
              <CodevalancheDesktopDeferredSettingsSection
                section="feedback"
                label={settingsT("settings.help.title")}
                active={activeSection === "feedback"}
                mounted={isCodevalancheSettingsSectionAllowed("feedback", input.sectionPolicy) && (activeSection === "feedback" || mountedDeferredSections.has("feedback"))}
              >
                <div className="space-y-6">
                  <CodevalancheExportLogsSection />
                  <CodevalancheProvideFeedbackPanel />
                </div>
              </CodevalancheDesktopDeferredSettingsSection>
              <CodevalancheDesktopDeferredSettingsSection
                section="about"
                label={settingsT("settings.about.title")}
                active={activeSection === "about"}
                mounted={isCodevalancheSettingsSectionAllowed("about", input.sectionPolicy) && (activeSection === "about" || mountedDeferredSections.has("about"))}
              >
                <CodevalancheDesktopAboutReleaseHistory
                  updateControl={<CodevalancheDesktopUpdateDownloadCard inline />}
                  automaticUpdatePreference={<CodevalancheDesktopSettingsUpdatesSection
                    settings={normalizeCodevalancheDesktopUpdateSettings(input.result?.settings.updates)}
                    canSave={Boolean(model?.canSave)} isSaving={input.isSaving}
                    disabledReason={settingsError} onChange={input.onUpdatesChange} />}
                  currentVersion={currentAppVersion || "…"}
                  view={releaseHistoryView}
                  currentProjectName={input.workspaceName}
                  currentProjectPath={input.workspaceRoot}
                  onViewChange={setReleaseHistoryView}
                />
              </CodevalancheDesktopDeferredSettingsSection>
              {/*
                ONE card, bound to whichever section is showing, rather than one
                copy pasted into each section body — and only on the sections
                that actually hold preferences.

                It used to render on ALL of them, which read as thorough and was
                the opposite: two thirds of the sections own nothing resettable,
                so the card arrived already dead, saying "this section already
                matches its defaults" or explaining that the section stores no
                preference at all. A permanently disabled control on fourteen
                screens teaches the reader to ignore it on the five where it
                works (owner 2026-08-31).

                The model behind it is still totality-checked against the whole
                section list, so a section left out here keeps its honest answer
                — it simply is not asked the question on screen.
              */}
              {!browserSettings && activeSection !== "appearance" && CODEVALANCHE_SETTINGS_SECTIONS_WITH_RESTORABLE_PREFERENCES.has(activeSection) ? (
                <div className="mt-6 empty:hidden">
                  <CodevalancheDesktopSettingsRestoreDefaultsSection
                    key={activeSection}
                    section={activeSection}
                    settings={input.result?.settings ?? null}
                    canSaveSettings={Boolean(model?.canSave)}
                    settingsBlockedReason={settingsError}
                    onSettingsRestore={input.onSettingsRestore}
                  />
                </div>
              ) : null}
              </CodevalancheStudioPanelBoundary>
            </div>
          </section>
          {/* A save/error never inserts a row above Settings or covers its controls. */}
          {input.preferenceFeedback !== undefined ? <div className="h-14 shrink-0 overflow-y-auto" data-testid="settings-preference-feedback-slot">
            <CodevalancheSettingsSaveFeedback feedback={input.preferenceFeedback} activeSection={activeSection} profileKey={input.connectionsProfileKey ?? null} />
          </div> : null}
          </div>
      {!browserSettings ? <CodevalancheStudioPanelBoundary name="settings-logout"><CodevalancheLogoutConfirmDialog
        open={isLogoutConfirmOpen}
        onOpenChange={setIsLogoutConfirmOpen}
      /></CodevalancheStudioPanelBoundary> : null}
    </div>
  )
}

function resolveSettingsProfileIdentity(
  result: settingsClient.CodevalancheDesktopSettingsClientResult | null,
  session: CodevalancheSession | null,
  isSessionLoading: boolean,
): CodevalancheProfileIdentity {
  const profile = normalizeCodevalancheDesktopProfileSettings(result?.settings.profile)
  if (isSessionLoading) return { displayName: "Codevalanche", handle: "@codevalanche" }
  // The SAME question the sidebar asks. This branch used to accept any session
  // as an account, so a guest — who has a local session but no account — had
  // that session's internal identity rendered as their profile: the sidebar
  // said "Guest" and this screen said the session's own display name, about the
  // same person at the same moment. A guest now reads their local profile here,
  // scoped separately so editing it cannot write over a real account's.
  if (session && !isCodevalancheRealAccountSession(session)) {
    return {
      scopeKey: "guest",
      displayName: profile.fullName || settingsT("settings.profile.guest"),
      handle: profile.handle || "@guest",
      avatarInitials: profile.avatarInitials,
      avatarImageDataUrl: profile.avatarImageDataUrl,
      avatarColorToken: profile.avatarColorToken,
      avatarUsesInitials: profile.avatarUsesInitials,
    }
  }
  if (session) {
    const account = resolveCodevalancheDesktopAccountProfile(profile, session)
    return {
      scopeKey: JSON.stringify([session.tenantId, session.userId]),
      displayName: account.displayName,
      handle: account.handle,
      avatarInitials: account.avatarInitials,
      avatarImageDataUrl: account.avatarImageDataUrl,
      avatarColorToken: account.avatarColorToken,
      avatarUsesInitials: account.avatarUsesInitials,
    }
  }
  return {
    scopeKey: "signed-out",
    displayName: profile.fullName || "Codevalanche",
    handle: profile.handle || "@codevalanche",
    avatarInitials: profile.avatarInitials,
    avatarImageDataUrl: profile.avatarImageDataUrl,
    avatarColorToken: profile.avatarColorToken,
    avatarUsesInitials: profile.avatarUsesInitials,
  }
}
