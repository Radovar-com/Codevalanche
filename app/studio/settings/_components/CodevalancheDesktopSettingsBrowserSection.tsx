"use client"

import { codevalancheRouteFetch } from "@/lib/client-runtime/codevalancheRouteRequest"
import { CodevalancheSettingsCannotSaveBanner } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsAtoms"

import { CodevalancheSettingsRow } from "@/app/studio/settings/_components/CodevalancheSettingsRow"
import { EmptyState, LoadingState, ErrorState } from "@/components/ui/screen-states"

import { Input } from "@/components/ui/input"
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { Camera, ChevronRight, Download, FolderOpen, Earth as Globe2, History, Link2, ShieldQuestion, Trash2 } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { Switch } from "@/components/ui/switch"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import type {
  CodevalancheDesktopBrowserAnnotationScreenshotMode,
  CodevalancheDesktopBrowserConsentMode,
  CodevalancheDesktopBrowserLinkDestination,
  CodevalancheDesktopBrowserSettings,
  CodevalancheDesktopBrowserSiteOverride,
} from "@/lib/desktop/codevalancheDesktopSettings.ts"
import { normalizeCodevalancheDesktopBrowserDownloadDirectory } from "@/lib/desktop/settings/index.ts"
import type { CodevalancheDesktopBrowserDownloadEntry } from "@/lib/desktop/codevalancheDesktopBrowserDataStore.ts"
import {
  createCodevalancheSettingsMessage,
  translateCodevalancheSettings as settingsT,
  translateCodevalancheSettingsMessage,
  type CodevalancheSettingsMessage,
} from "@/lib/localization/codevalancheSettingsLocalization.ts"
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_GROUP_CLASS,
  SETTINGS_GROUP_TITLE_CLASS,
  SETTINGS_PAGE_CLASS,
  SETTINGS_PAGE_TITLE_CLASS,
  SETTINGS_ROW_DESCRIPTION_CLASS,
  SETTINGS_ROW_LABEL_CLASS,
} from "@/lib/ui/settings-layout-styles"
import {
  CODEVALANCHE_DESKTOP_BROWSER_DOWNLOADS_ROUTE,
  CODEVALANCHE_DESKTOP_BROWSER_HISTORY_ROUTE,
  fetchCodevalancheDesktopBrowserDownloadsOutcomeViaApi,
} from "@/lib/desktop/codevalancheDesktopBrowserDataClient.ts"
import { CodevalancheDesktopSettingsBrowserHistoryPage } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsBrowserHistoryPage"

export const CODEVALANCHE_BROWSER_SETTINGS_TEST_ID = "codevalanche-browser-settings"

const LINK_DESTINATIONS: readonly CodevalancheDesktopBrowserLinkDestination[] = ["in_app", "default_browser"]
const ANNOTATION_MODES: readonly CodevalancheDesktopBrowserAnnotationScreenshotMode[] = ["always", "ask", "never"]
const CONSENT_MODES: readonly CodevalancheDesktopBrowserConsentMode[] = ["ask", "allow", "block"]

/**
 * Whether a page the agent drives can save a file at all: the global Downloads
 * mode is not Block, or one remembered site allows downloads. The download
 * folder, "ask where to save" and the download list only matter then; under
 * Block (the default) they had no effect, so the page does not show them.
 */
export function isCodevalancheDesktopBrowserDownloadPossible(settings: CodevalancheDesktopBrowserSettings): boolean {
  return settings.downloads !== "block" || settings.siteOverrides.some((override) => override.downloads === "allow")
}

/**
 * Browser settings: only what the person controls, each read by something real.
 * The link destinations, the full-URL toggle and the annotation mode are read
 * by the Studio browser panel; the two consent modes and the remembered sites
 * by the agent's browser tools (workspaceBrowserAgentConsentPolicy.ts and the
 * embedded-browser broker); the download folder and "ask where to save" by the
 * agent browser's download handler. Browsing data comes from the server-side
 * store so it survives the per-boot Studio origin.
 *
 * Owner decision 2026-09-23: there is no "let the agent control the browser"
 * switch. The agent may use the built-in browser, as in Claude, and asks in the
 * conversation the first time it wants a site. The download controls are shown
 * only while a page the agent drives may actually save a file; under Block they
 * had no effect. The camera and microphone rows went too: they were not
 * controls, the app shell refuses both for every site.
 *
 * Deliberately absent: autofill, passwords and contact information. The app
 * never handles them, so there is nothing to configure.
 *
 * Owner, 12 Oct 2026: the browsing history is its own page (Browser ▸
 * Browsing history), opened from one row here and left with Back, the way
 * About opens Release history. That page owns the history, its search, its
 * removals and the one "Clear browsing data"; this page keeps the downloads.
 */
export function CodevalancheDesktopSettingsBrowserSection(input: {
  settings: CodevalancheDesktopBrowserSettings
  isSaving: boolean
  canSave: boolean
  disabledReason?: string | null
  onRetry: () => void
  onChange: (next: CodevalancheDesktopBrowserSettings) => void
  fetchImpl?: typeof fetch
}) {
  const fetchImpl = input.fetchImpl ?? (typeof fetch === "function" ? codevalancheRouteFetch : null)
  const [view, setView] = useState<"browser" | "history">("browser")
  const [downloads, setDownloads] = useState<readonly CodevalancheDesktopBrowserDownloadEntry[]>([])
  const [loadingData, setLoadingData] = useState(true)
  const [dataError, setDataError] = useState<CodevalancheSettingsMessage | null>(null)
  const [downloadDirectoryDraft, setDownloadDirectoryDraft] = useState(input.settings.downloadDirectory)
  const preferenceDisabled = input.isSaving || !input.canSave
  const downloadsPossible = isCodevalancheDesktopBrowserDownloadPossible(input.settings)
  const showingBrowser = view === "browser"
  const downloadsGeneration = useRef(0)

  useEffect(() => {
    setDownloadDirectoryDraft(input.settings.downloadDirectory)
  }, [input.settings.downloadDirectory])

  const refreshDownloads = useCallback(async () => {
    const generation = ++downloadsGeneration.current
    if (!fetchImpl) {
      setLoadingData(false)
      return
    }
    setLoadingData(true)
    try {
      const nextDownloads = await fetchCodevalancheDesktopBrowserDownloadsOutcomeViaApi({}, fetchImpl)
      if (generation !== downloadsGeneration.current) return
      if (nextDownloads.ok) setDownloads(nextDownloads.entries)
      setDataError(nextDownloads.ok ? null : createCodevalancheSettingsMessage("settings.browser.downloadsLoadFailed"))
    } catch {
      if (generation !== downloadsGeneration.current) return
      setDataError(createCodevalancheSettingsMessage("settings.browser.downloadsLoadFailed"))
    } finally {
      if (generation === downloadsGeneration.current) setLoadingData(false)
    }
  }, [fetchImpl])

  // The download list is read only while it is on screen, and again on the way
  // back from the history page, whose "Clear browsing data" empties it too.
  useEffect(() => {
    if (!showingBrowser || !downloadsPossible) return
    void refreshDownloads()
    return () => { downloadsGeneration.current++ }
  }, [refreshDownloads, showingBrowser, downloadsPossible])

  function update(patch: Partial<CodevalancheDesktopBrowserSettings>) {
    input.onChange({ ...input.settings, ...patch })
  }

  // The typed folder goes through the same rule the saved settings use, before
  // it is saved. RETIRED HERE: the text was only trimmed and saved as typed;
  // the settings normalizer then stored "" for anything not absolute (a path
  // pasted with Explorer's "Copy as path" quotes, %USERPROFILE%, ~), the page
  // still said "Saved on this device", and downloads went to the default folder.
  // Now quotes are dropped, a path that is still not absolute is not saved and
  // the field goes back to the folder that is saved, and the field shows the
  // exact value that was saved.
  function commitDownloadDirectory() {
    const typed = downloadDirectoryDraft.trim()
    const next = normalizeCodevalancheDesktopBrowserDownloadDirectory(typed)
    if (typed && !next) {
      setDownloadDirectoryDraft(input.settings.downloadDirectory)
      return
    }
    setDownloadDirectoryDraft(next)
    if (next === input.settings.downloadDirectory) return
    update({ downloadDirectory: next })
  }

  // #209: Forget drops the answers saved for a site, so it names the site and asks first.
  // The site stays set while the dialog fades out, so its text does not change under the eye.
  const [forgettingSite, setForgettingSite] = useState<CodevalancheDesktopBrowserSiteOverride | null>(null)
  const [forgetSiteConfirmOpen, setForgetSiteConfirmOpen] = useState(false)
  function forgetSite(override: CodevalancheDesktopBrowserSiteOverride) {
    update({ siteOverrides: input.settings.siteOverrides.filter((candidate) => candidate.origin !== override.origin) })
  }

  if (!showingBrowser) {
    return <CodevalancheDesktopSettingsBrowserHistoryPage fetchImpl={fetchImpl} onBack={() => setView("browser")} />
  }

  return (
    <section className={SETTINGS_PAGE_CLASS} data-testid={CODEVALANCHE_BROWSER_SETTINGS_TEST_ID}>
      {/* Owner, 12 Oct 2026: titles only, one line per row, no closing caveat paragraph. */}
      <h2 className={SETTINGS_PAGE_TITLE_CLASS}>{settingsT("settings.browser.title")}</h2>

      {!input.canSave && input.disabledReason ? (
        <CodevalancheSettingsCannotSaveBanner reason={input.disabledReason} onRetry={input.onRetry} />
      ) : null}

      <CodevalancheBrowserGeneralRows settings={input.settings} disabled={preferenceDisabled} onChange={update} />

      <CodevalancheBrowserConsentRows settings={input.settings} disabled={preferenceDisabled} onChange={update} />

      <div className={SETTINGS_GROUP_CLASS}>
        <SectionLabel title={settingsT("settings.browser.rememberedSitesTitle")} />
        <SettingsCard>
          {input.settings.siteOverrides.length === 0 ? (
            <EmptyState message={settingsT("settings.browser.siteOverridesEmpty")} actionLabel={settingsT("common.refresh")} onAction={input.onRetry} />
          ) : input.settings.siteOverrides.map((override) => (
            <div
              key={override.origin}
              data-testid="codevalanche-browser-settings-site-override"
              className="flex items-center justify-between gap-4 border-b border-[var(--cv-border-subtle)] px-4 py-3 last:border-b-0"
            >
              <div className="min-w-0">
                <div className="truncate text-platform-caption font-semibold text-[var(--cv-fg)]">{override.origin}</div>
                <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{describeSiteOverride(override)}</p>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={settingsT("settings.browser.siteOverrideForget", { origin: override.origin })}
                disabled={preferenceDisabled}
                onClick={() => {
                  setForgettingSite(override)
                  setForgetSiteConfirmOpen(true)
                }}
                className="text-[var(--cv-danger)]"
              >
                <Trash2 className="size-[var(--cv-icon)]" />
              </Button>
            </div>
          ))}
        </SettingsCard>
      </div>

      {downloadsPossible ? (
        <div className={SETTINGS_GROUP_CLASS} data-testid="codevalanche-browser-settings-downloads-section">
          <SectionLabel title={settingsT("settings.browser.downloadsTitle")} />
          <SettingsCard>
            <div className="border-b border-[var(--cv-border-subtle)] px-4 py-4 last:border-b-0">
              <div className="flex items-start gap-3 text-[var(--cv-fg-muted)]">
                <span className="mt-1"><FolderOpen className="size-[var(--cv-icon-lg)]" /></span>
                <div className="min-w-0 flex-1">
                  <label htmlFor="codevalanche-browser-settings-download-directory" className={SETTINGS_ROW_LABEL_CLASS}>
                    {settingsT("settings.browser.downloadLocationTitle")}
                  </label>
                  <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>
                    {settingsT("settings.browser.downloadLocationDescription")}
                  </p>
                  <Input
                    id="codevalanche-browser-settings-download-directory"
                    data-testid="codevalanche-browser-settings-download-directory"
                    value={downloadDirectoryDraft}
                    disabled={preferenceDisabled}
                    onChange={(event) => setDownloadDirectoryDraft(event.target.value)}
                    onBlur={commitDownloadDirectory}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") commitDownloadDirectory()
                    }}
                    className="mt-2 h-[var(--cv-control-md)] font-mono text-platform-caption"
                  />
                </div>
              </div>
            </div>
            {/* Only an Ask prompt offers a folder; Allow saves straight into the one above. */}
            {input.settings.downloads === "ask" ? (
              <ToggleRow
                icon={<Download className="size-[var(--cv-icon-lg)]" />}
                title={settingsT("settings.browser.askWhereToSaveTitle")}
                description={settingsT("settings.browser.askWhereToSaveDescription")}
                checked={input.settings.askWhereToSaveDownloads}
                disabled={preferenceDisabled}
                testId="codevalanche-browser-settings-ask-where-to-save"
                onCheckedChange={(askWhereToSaveDownloads) => update({ askWhereToSaveDownloads })}
              />
            ) : null}
          </SettingsCard>
          <SectionLabel title={settingsT("settings.browser.downloadHistoryTitle")} />
          <SettingsCard>
            {loadingData && downloads.length === 0 ? (
              <LoadingState label={settingsT("settings.browser.readingData")} />
            ) : !dataError && downloads.length === 0 ? (
              <EmptyState message={settingsT("settings.browser.downloadHistoryEmpty")} actionLabel={settingsT("common.retry")} onAction={() => void refreshDownloads()} />
            ) : downloads.map((entry) => (
              <div
                key={entry.id}
                data-testid="codevalanche-browser-settings-download-row"
                className="flex items-center justify-between gap-4 border-b border-[var(--cv-border-subtle)] px-4 py-3 last:border-b-0"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <Download className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
                  <div className="min-w-0">
                    <div className="truncate text-platform-caption font-semibold text-[var(--cv-fg)]">{entry.filename}</div>
                    <p className="mt-1 truncate text-platform-caption text-[var(--cv-fg-muted)]">{entry.savedPath || entry.url}</p>
                  </div>
                </div>
                <span className="shrink-0 text-platform-caption text-[var(--cv-fg-muted)]">{settingsT(downloadStatusKey(entry.status))}</span>
              </div>
            ))}
          </SettingsCard>
          {dataError ? <ErrorState message={translateCodevalancheSettingsMessage(dataError)} retryLabel={settingsT("common.retry")} onRetry={() => void refreshDownloads()} /> : null}
        </div>
      ) : null}

      {/* Owner, 12 Oct 2026: one row that opens the history page. A card holding a
          single control does not restate its own title above itself. */}
      <div className={SETTINGS_GROUP_CLASS}>
        <SettingsCard>
          <Button
            variant="native"
            size="unstyled"
            type="button"
            data-testid="codevalanche-browser-settings-history-link"
            onClick={() => setView("history")}
            className="flex h-10 w-full items-center justify-between gap-4 px-4 text-start ui-hover-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--cv-border-strong)] focus-visible:ring-offset-0"
          >
            <span className="flex min-w-0 items-center gap-3 text-[var(--cv-fg-muted)]">
              <History aria-hidden className="size-[var(--cv-icon-lg)] shrink-0" />
              <span className={SETTINGS_ROW_LABEL_CLASS}>{settingsT("settings.browser.historyTitle")}</span>
            </span>
            <ChevronRight aria-hidden className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)] rtl:rotate-180" />
          </Button>
        </SettingsCard>
      </div>

      <ConfirmDialog
        open={forgetSiteConfirmOpen}
        onOpenChange={setForgetSiteConfirmOpen}
        title={settingsT("settings.browser.siteOverrideForgetTitle")}
        objectName={forgettingSite?.origin}
        description={settingsT("settings.browser.siteOverrideForgetBody")}
        confirmLabel={settingsT("settings.browser.siteOverrideForgetAction")}
        cancelLabel={settingsT("common.cancel")}
        isPending={false}
        onConfirm={() => {
          setForgetSiteConfirmOpen(false)
          if (forgettingSite) forgetSite(forgettingSite)
        }}
        testId="codevalanche-browser-settings-forget-site-confirm"
      />
    </section>
  )
}

/** "Opening websites: Allow", plus "Downloads: Block" when that was remembered too. */
function describeSiteOverride(override: CodevalancheDesktopBrowserSiteOverride): string {
  const parts: string[] = []
  if (override.openWebsites !== "inherit") {
    parts.push(`${settingsT("settings.browser.openWebsitesTitle")}: ${settingsT(siteDecisionKey(override.openWebsites))}`)
  }
  if (override.downloads !== "inherit") {
    parts.push(`${settingsT("settings.browser.downloadsConsentTitle")}: ${settingsT(siteDecisionKey(override.downloads))}`)
  }
  return parts.join(" · ")
}

function linkDestinationKey(value: CodevalancheDesktopBrowserLinkDestination) {
  return value === "in_app" ? "settings.browser.destination.in_app" : "settings.browser.destination.default_browser"
}

function annotationModeKey(value: CodevalancheDesktopBrowserAnnotationScreenshotMode) {
  return value === "always"
    ? "settings.browser.annotation.always"
    : value === "ask"
      ? "settings.browser.annotation.ask"
      : "settings.browser.annotation.never"
}

function consentModeKey(value: CodevalancheDesktopBrowserConsentMode) {
  return value === "ask"
    ? "settings.browser.consent.ask"
    : value === "allow"
      ? "settings.browser.consent.allow"
      : "settings.browser.consent.block"
}

function siteDecisionKey(value: CodevalancheDesktopBrowserSiteOverride["openWebsites"]) {
  return value === "allow"
    ? "settings.browser.consent.allow"
    : value === "block"
      ? "settings.browser.consent.block"
      : "settings.browser.siteOverrideInherit"
}

function downloadStatusKey(value: CodevalancheDesktopBrowserDownloadEntry["status"]) {
  return value === "saved"
    ? "settings.browser.downloadStatus.saved"
    : value === "cancelled"
      ? "settings.browser.downloadStatus.cancelled"
      : "settings.browser.downloadStatus.failed"
}

function SettingsCard({ children }: { children: ReactNode }) {
  return <div className={SETTINGS_CARD_CLASS}>{children}</div>
}

/** A group heading is a title only (owner, 12 Oct 2026). */
function SectionLabel(input: { title: string }) {
  return <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{input.title}</h3>
}


function ToggleRow(input: {
  icon: ReactNode
  title: string
  description: string
  checked: boolean
  disabled: boolean
  testId: string
  onCheckedChange: (checked: boolean) => void
}) {
  return (
    <CodevalancheSettingsRow title={input.title} description={input.description} icon={input.icon} layout="icon">
      <Switch data-testid={input.testId} checked={input.checked} disabled={input.disabled} aria-label={input.title} onCheckedChange={input.onCheckedChange} />
    </CodevalancheSettingsRow>
  )
}


function ChoiceRow(input: {
  icon: ReactNode
  title: string
  description?: string
  value: string
  options: readonly { value: string; label: string }[]
  disabled: boolean
  testId: string
  onChange: (value: string) => void
}) {
  return (
    <CodevalancheSettingsRow title={input.title} description={input.description} icon={input.icon} layout="icon">
      <Select value={input.value} disabled={input.disabled} onValueChange={input.onChange}>
        <SelectTrigger presentation="caption-natural" size="default" data-testid={input.testId} aria-label={input.title} className="max-w-[calc(var(--cv-u)*220)] shrink-0">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {input.options.map((option) => (
            <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>
          ))}
        </SelectContent>
      </Select>
    </CodevalancheSettingsRow>
  )
}

export { CODEVALANCHE_DESKTOP_BROWSER_DOWNLOADS_ROUTE, CODEVALANCHE_DESKTOP_BROWSER_HISTORY_ROUTE }


export function CodevalancheBrowserConsentRows({ settings, disabled, onChange }: {
  readonly settings: Pick<CodevalancheDesktopBrowserSettings, "openWebsites" | "downloads">
  readonly disabled: boolean
  readonly onChange: (change: Partial<Pick<CodevalancheDesktopBrowserSettings, "openWebsites" | "downloads">>) => void
}) {
  return (
    <div className={SETTINGS_GROUP_CLASS}>
      <SectionLabel title={settingsT("settings.browser.permissionsTitle")} />
      <SettingsCard>
        <ChoiceRow
          icon={<ShieldQuestion className="size-[var(--cv-icon-lg)]" />}
          title={settingsT("settings.browser.openWebsitesTitle")}
          description={settingsT("settings.browser.openWebsitesAskDescription")}
          value={settings.openWebsites}
          options={CONSENT_MODES.map((value) => ({ value, label: settingsT(consentModeKey(value)) }))}
          disabled={disabled}
          testId="codevalanche-browser-settings-open-websites"
          onChange={(openWebsites) => onChange({ openWebsites: openWebsites as CodevalancheDesktopBrowserConsentMode })}
        />
        <ChoiceRow
          icon={<Download className="size-[var(--cv-icon-lg)]" />}
          title={settingsT("settings.browser.downloadsConsentTitle")}
          description={settingsT("settings.browser.downloadsConsentDescription")}
          value={settings.downloads}
          options={CONSENT_MODES.map((value) => ({ value, label: settingsT(consentModeKey(value)) }))}
          disabled={disabled}
          testId="codevalanche-browser-settings-downloads-consent"
          onChange={(downloads) => onChange({ downloads: downloads as CodevalancheDesktopBrowserConsentMode })}
        />
      </SettingsCard>
    </div>
  )
}


type BrowserGeneralPreferences = Pick<CodevalancheDesktopBrowserSettings,
  "webLinkDestination" | "localLinkDestination" | "showFullUrl" | "annotationScreenshots">

export function CodevalancheBrowserGeneralRows({ settings, disabled, onChange }: {
  readonly settings: BrowserGeneralPreferences
  readonly disabled: boolean
  readonly onChange: (change: Partial<BrowserGeneralPreferences>) => void
}) {
  return (
    <div className={SETTINGS_GROUP_CLASS}>
      <SectionLabel title={settingsT("settings.browser.general")} />
      <SettingsCard>
        <ChoiceRow
          icon={<Link2 className="size-[var(--cv-icon-lg)]" />}
          title={settingsT("settings.browser.webLinks")}
          value={settings.webLinkDestination}
          options={LINK_DESTINATIONS.map((value) => ({ value, label: settingsT(linkDestinationKey(value)) }))}
          disabled={disabled}
          testId="codevalanche-browser-settings-web-links"
          onChange={(webLinkDestination) => onChange({ webLinkDestination: webLinkDestination as CodevalancheDesktopBrowserLinkDestination })}
        />
        <ChoiceRow
          icon={<Globe2 className="size-[var(--cv-icon-lg)]" />}
          title={settingsT("settings.browser.localLinks")}
          value={settings.localLinkDestination}
          options={LINK_DESTINATIONS.map((value) => ({ value, label: settingsT(linkDestinationKey(value)) }))}
          disabled={disabled}
          testId="codevalanche-browser-settings-local-links"
          onChange={(localLinkDestination) => onChange({ localLinkDestination: localLinkDestination as CodevalancheDesktopBrowserLinkDestination })}
        />
        <ToggleRow
          icon={<Globe2 className="size-[var(--cv-icon-lg)]" />}
          title={settingsT("settings.browser.showFullUrlTitle")}
          description={settingsT("settings.browser.showFullUrlDescription")}
          checked={settings.showFullUrl}
          disabled={disabled}
          testId="codevalanche-browser-settings-show-full-url"
          onCheckedChange={(showFullUrl) => onChange({ showFullUrl })}
        />
        <ChoiceRow
          icon={<Camera className="size-[var(--cv-icon-lg)]" />}
          title={settingsT("settings.browser.annotationTitle")}
          description={settingsT("settings.browser.annotationDescription")}
          value={settings.annotationScreenshots}
          options={ANNOTATION_MODES.map((value) => ({ value, label: settingsT(annotationModeKey(value)) }))}
          disabled={disabled}
          testId="codevalanche-browser-settings-annotation-screenshots"
          onChange={(annotationScreenshots) => onChange({ annotationScreenshots: annotationScreenshots as CodevalancheDesktopBrowserAnnotationScreenshotMode })}
        />
      </SettingsCard>
    </div>
  )
}
