"use client"

import { useEffect, useRef, useState, type ComponentType } from "react"

import { CodevalancheRecipeEditor } from "@/app/studio/_components/CodevalancheRecipes"
import { CodevalancheStudioProjectIconMark } from "@/app/studio/_components/CodevalancheStudioProjectIcon"
import { CodevalancheStudioProjectIconDialog } from "@/app/studio/_components/CodevalancheStudioProjectIconDialog"
import { CODEVALANCHE_STUDIO_DEFAULT_PROJECT_ICON_COLOR, type CodevalancheStudioProjectIcon } from "@/app/studio/_components/codevalancheStudioProjectIcons"
import { CodevalancheOnboardingCheckRow } from "@/app/studio/_components/onboarding/CodevalancheOnboardingCheckRow"
import { CodevalancheArchiveRow } from "@/app/studio/settings/_components/CodevalancheAppArchiveSection"
import { CodevalancheDesktopWhatsNewSummary } from "@/app/studio/settings/_components/CodevalancheDesktopAboutReleaseHistory"
import { CodevalancheDesktopImportSourceCard } from "@/app/studio/settings/_components/CodevalancheDesktopImportSection"
import { CodevalancheDesktopSettingsGitCard, CodevalancheDesktopSettingsTerminalPreferences } from "@/app/studio/settings/_components/CodevalancheDesktopSettingsTerminalSection"
import { CodevalancheDesktopWebRemoteView } from "@/app/studio/settings/_components/CodevalancheDesktopWebRemoteView"
import { CodevalancheMobileBridgeDeviceList } from "@/app/studio/settings/_components/CodevalancheMobileBridgeDeviceList"
import { buildCodevalancheAppArchiveRows } from "@/app/studio/settings/_components/codevalancheAppArchiveGroupingModel"
import { buildCodevalancheDesktopImportSourceCardView, formatCodevalancheDesktopImportRunOutcome, type CodevalancheDesktopImportRunOutcome } from "@/app/studio/settings/_components/codevalancheDesktopImportSectionModel"
import { CodevalancheFeedbackAccountContextStatus } from "@/app/studio/settings/_components/feedback/codevalancheFeedbackAccountContext"
import { CodevalancheDiskSpaceSection } from "@/app/studio/settings/_components/storage/CodevalancheDiskSpaceSection"
import { Button } from "@/components/ui/button"
import { normalizeCodevalancheDesktopGitSettings, normalizeCodevalancheDesktopTerminalSettings } from "@/lib/desktop/codevalancheDesktopSettings"
import type { CodevalancheMobileBridgeDevice } from "@/lib/desktop/codevalancheDesktopMobileBridge"
import type { WebRemoteInvitation, WebRemoteOwnerCommand, WebRemoteSnapshot } from "@/lib/desktop/codevalancheDesktopWebRemoteContracts"
import type { CodevalancheOnboardingCheck } from "@/lib/desktop/onboarding/codevalancheOnboardingChecks"
import type { CodevalancheDiskSpaceReport, CodevalancheDiskSpaceRowId } from "@/lib/desktop/storage/codevalancheDiskSpaceClient"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
import { formatCodevalancheSettingsRelativeTime, translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { formatCodevalancheDateTime } from "@/lib/localization/codevalancheTimeFormat"
import type { Recipe } from "@/lib/recipes/codevalancheRecipes"
import { SETTINGS_CARD_CLASS } from "@/lib/ui/settings-layout-styles"

const SAMPLE_TIME = "2026-11-26T12:00:00.000Z"
const SAMPLE_PROJECT = { id: "vitrina-project", name: "README", rootDir: "/demo/README" }
const SAMPLE_ACTION_MS = 450

function useSampleAction() {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [pending, setPending] = useState(false)
  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current)
  }, [])

  function run(action: () => void) {
    if (timer.current !== null) return
    setPending(true)
    timer.current = setTimeout(() => {
      timer.current = null
      action()
      setPending(false)
    }, SAMPLE_ACTION_MS)
  }

  return { pending, run }
}

function ProjectIconExample() {
  const [open, setOpen] = useState(false)
  const [icon, setIcon] = useState<CodevalancheStudioProjectIcon>({ kind: "monogram", letters: "R", color: CODEVALANCHE_STUDIO_DEFAULT_PROJECT_ICON_COLOR })
  const trigger = useRef<HTMLButtonElement>(null)
  return <div className="flex flex-wrap items-center gap-3">
    <CodevalancheStudioProjectIconMark icon={icon} fallbackName={SAMPLE_PROJECT.name} />
    <Button ref={trigger} variant="outline" onClick={() => setOpen(true)}>{studioT("studio.projectSettings.chooseIcon")}</Button>
    <CodevalancheStudioProjectIconDialog open={open} onOpenChange={setOpen} current={icon}
      projectName={SAMPLE_PROJECT.name} onSave={setIcon} returnFocusRef={trigger} />
  </div>
}

function GitExample() {
  const [settings, setSettings] = useState(() => normalizeCodevalancheDesktopGitSettings({}))
  return <CodevalancheDesktopSettingsGitCard settings={settings} disabled={false} onChange={setSettings} />
}

const SAMPLE_TERMINAL = {
  probed: true,
  shells: [{ shell: "powershell", label: "PowerShell", executablePath: "powershell.exe" }],
} as const

function TerminalExample() {
  const [settings, setSettings] = useState(() => normalizeCodevalancheDesktopTerminalSettings({ integratedShell: "git-bash" }))
  return <CodevalancheDesktopSettingsTerminalPreferences settings={settings} disabled={false} onChange={setSettings}
    detection={SAMPLE_TERMINAL} />
}

function RecipeExample() {
  const [open, setOpen] = useState(false)
  const [saved, setSaved] = useState<Recipe | null>(null)
  return <div className="flex flex-wrap items-center gap-3">
    <Button variant="outline" onClick={() => setOpen(true)}>{studioT(saved ? "studio.recipes.editTitle" : "studio.recipes.add")}</Button>
    {saved ? <output>{saved.name}</output> : null}
    {open ? <CodevalancheRecipeEditor
      recipe={saved ?? { id: "vitrina-recipe", name: "", text: "" }}
      title={studioT(saved ? "studio.recipes.editTitle" : "studio.recipes.new")}
      onClose={() => setOpen(false)}
      onSave={recipe => { setSaved(recipe); return true }}
    /> : null}
  </div>
}

const ARCHIVED_ROWS = buildCodevalancheAppArchiveRows({
  sources: [
    { workspaceId: SAMPLE_PROJECT.id, workspaceName: SAMPLE_PROJECT.name, workspaceRootDir: SAMPLE_PROJECT.rootDir,
      conversationId: "vitrina-archived-1", title: "README.md", archiveRecord: null, updatedAt: SAMPLE_TIME },
    { workspaceId: "vitrina-removed-project", workspaceName: "CHANGELOG", workspaceRootDir: "/demo/CHANGELOG", removedFromRegistry: true,
      conversationId: "vitrina-archived-2", title: "CHANGELOG.md", archiveRecord: null, updatedAt: SAMPLE_TIME },
  ],
  projects: [SAMPLE_PROJECT],
  projectlessWorkspaceIds: [],
})

function ArchiveExample() {
  const { translator, presentation } = useCodevalancheLocalization()
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set())
  const [restoring, setRestoring] = useState<string | null>(null)
  const [restored, setRestored] = useState<string | null>(null)
  const { pending, run } = useSampleAction()

  return <div className={SETTINGS_CARD_CLASS}>
    {ARCHIVED_ROWS.filter(row => restored !== row.key).map(row => <CodevalancheArchiveRow
      key={row.key} row={row} selected={selected.has(row.key)} pending={pending} restoring={restoring === row.key}
      onToggleSelected={() => setSelected(current => {
        const next = new Set(current)
        if (next.has(row.key)) next.delete(row.key)
        else next.add(row.key)
        return next
      })}
      onUnarchive={() => {
        setRestoring(row.key)
        run(() => { setRestored(row.key); setRestoring(null) })
      }}
      formatTime={iso => formatCodevalancheDateTime(iso, presentation)}
      t={translator.t}
    />)}
  </div>
}

const SAMPLE_DISK: CodevalancheDiskSpaceReport = {
  rows: [
    { id: "undo", bytes: 24_000_000, reclaimableBytes: 12_000_000 },
    { id: "journals", bytes: 6_000_000, reclaimableBytes: 0 },
    { id: "worktrees", bytes: 4_000_000, reclaimableBytes: 0 },
  ],
}

function DiskExample() {
  const [{ read, clear }] = useState(() => {
    let report = SAMPLE_DISK
    let attempt = 0
    return {
      read: async () => report,
      clear: async (id: CodevalancheDiskSpaceRowId) => {
        await new Promise<void>(resolve => setTimeout(resolve, SAMPLE_ACTION_MS))
        if (++attempt === 1) return null
        const freedBytes = report.rows.find(row => row.id === id)?.reclaimableBytes ?? 0
        report = {
          rows: report.rows.map(row => row.id === id ? { ...row, bytes: row.bytes - row.reclaimableBytes, reclaimableBytes: 0 } : row),
          cleared: { row: id, freedBytes },
        }
        return report
      },
    }
  })

  return <div className={SETTINGS_CARD_CLASS}><CodevalancheDiskSpaceSection read={read} clear={clear} /></div>
}

function ImportExample() {
  const [outcome, setOutcome] = useState<CodevalancheDesktopImportRunOutcome>()
  const { pending, run } = useSampleAction()
  const cards = [
    { sourceId: "codex", label: "Codex", installed: true, available: true, unavailableReason: null, conversationCount: 3, storagePath: null },
    { sourceId: "cursor", label: "Cursor", installed: false, available: false, unavailableReason: null, conversationCount: 0, storagePath: null },
  ].map(source => buildCodevalancheDesktopImportSourceCardView({ source, lastSyncAt: null, now: Date.parse(SAMPLE_TIME) }))
  return <div className="grid gap-2">
    {cards.map(card => <CodevalancheDesktopImportSourceCard key={card.sourceId} card={card}
      busy={pending && card.canImport} disabled={pending} outcome={card.canImport ? outcome : undefined}
      onImport={() => run(() => setOutcome(formatCodevalancheDesktopImportRunOutcome({
        id: "vitrina-import", sourceId: card.sourceId, mode: "manual", startedAt: SAMPLE_TIME, finishedAt: SAMPLE_TIME,
        conversationsImported: outcome?.isError ? 3 : 0, conversationsUpdated: 0, messagesImported: outcome?.isError ? 12 : 0,
        error: outcome ? null : "vitrina-preview",
      })))} />)}
  </div>
}

function AboutExample() {
  const [open, setOpen] = useState(true)
  const title = settingsT("settings.common.whatSNewInCodevalanche")
  return open ? <CodevalancheDesktopWhatsNewSummary currentVersion="1.1.75"
    entry={{
      version: "1.1.75",
      releaseDate: "",
      dateLabel: "",
      title,
      isEmpty: false,
      sections: [{ title: settingsT("settings.common.releaseHistory"), items: [
        { text: settingsT("settings.about.revisitTheSameNotesCodevalancheShowsAfterAn"), tone: "normal" },
      ] }],
    }}
    onAcknowledge={() => setOpen(false)}
  /> : <Button type="button" variant="outline" onClick={() => setOpen(true)}>{title}</Button>
}

function SetupExample() {
  const { pending, run } = useSampleAction()
  const [checkedAgain, setCheckedAgain] = useState(false)
  const privacy: CodevalancheOnboardingCheck = {
    stepId: "privacy", state: "satisfied",
    headline: settingsT("settings.setup.check.privacy.read"),
    detail: settingsT("settings.setup.check.privacy.readDetail"),
    evidenceLine: null, observedAt: SAMPLE_TIME, retryable: false, diagnosticsRelevant: false,
  }
  const providers: CodevalancheOnboardingCheck = {
    stepId: "providers", state: pending ? "checking" : checkedAgain ? "satisfied" : "error",
    headline: settingsT(pending ? "settings.setup.check.providers.checking"
      : checkedAgain ? "settings.setup.check.providers.signedInWhenLastChecked" : "settings.setup.check.providers.readFailed"),
    detail: settingsT(checkedAgain ? "settings.setup.check.providers.signedInDetail" : "settings.setup.check.providers.staleDetail"),
    evidenceLine: null, observedAt: checkedAgain ? SAMPLE_TIME : null, retryable: !checkedAgain, diagnosticsRelevant: !checkedAgain,
  }
  return <div className={SETTINGS_CARD_CLASS}>
    <CodevalancheOnboardingCheckRow check={privacy} variant="row" className="border-b border-[var(--cv-border-subtle)]" />
    <CodevalancheOnboardingCheckRow check={providers} variant="row" action={!pending && !checkedAgain
      ? <Button type="button" variant="outline" size="sm" onClick={() => run(() => setCheckedAgain(true))}>{settingsT("common.retry")}</Button>
      : null} />
  </div>
}

function FeedbackExample() {
  const { pending, run } = useSampleAction()
  return <CodevalancheFeedbackAccountContextStatus state={pending ? "loading" : "retryable"} onRetry={() => run(() => {})} />
}

const SAMPLE_REMOTE: WebRemoteSnapshot = {
  available: true, enabled: true, relay: "connected",
  pending: [], matching: [],
  browsers: [{ requestId: "vitrina-browser", browser: "Microsoft Edge", os: "Windows", lastUsedAt: null }],
}

function WebRemoteExample() {
  const { translator } = useCodevalancheLocalization()
  const { pending, run } = useSampleAction()
  const [snapshot, setSnapshot] = useState(SAMPLE_REMOTE)
  const [invitation, setInvitation] = useState<WebRemoteInvitation | null>(null)

  function command(input: WebRemoteOwnerCommand) {
    run(() => {
      if (input.action === "open-pairing") setInvitation({ code: "00000000", expiresAt: 0 })
      if (input.action === "enable" || input.action === "disable") {
        setSnapshot(current => ({ ...current, enabled: input.action === "enable" }))
        setInvitation(null)
      }
      if (input.action === "logout-all") setSnapshot(current => ({ ...current, browsers: [] }))
      if (input.action === "revoke") setSnapshot(current => ({
        ...current, browsers: current.browsers.filter(browser => browser.requestId !== input.requestId),
      }))
    })
  }

  return <CodevalancheDesktopWebRemoteView snapshot={snapshot} busy={pending} error={null} t={translator.t}
    onCommand={command} formatTime={formatCodevalancheSettingsRelativeTime} invitation={invitation} />
}

const SAMPLE_PAIRED_DEVICES: readonly CodevalancheMobileBridgeDevice[] = [
  { deviceId: "dev_0000000000000001", name: "Pixel 8", createdAt: 0, lastSeenAt: 0, platform: "android", deviceKind: "phone" },
  { deviceId: "dev_0000000000000002", name: "iPad", createdAt: 0, lastSeenAt: 0, platform: "ios", deviceKind: "phone" },
  { deviceId: "dev_0000000000000003", name: "Chrome · Windows", createdAt: 0, lastSeenAt: 0, deviceKind: "browser" },
]

/** Devices screen: one online phone, one silent phone, one browser; rename and revoke work on the sample. */
function MobileBridgeDevicesExample() {
  const { pending, run } = useSampleAction()
  const seed = () => SAMPLE_PAIRED_DEVICES.map((device, index) => ({ ...device, lastSeenAt: index === 0 ? Date.now() : Date.now() - 3_600_000 }))
  const [devices, setDevices] = useState(seed)
  // The real card hides an empty list; the example brings its sample devices back so it never shows an empty frame.
  useEffect(() => {
    if (devices.length > 0 || pending) return
    const timer = setTimeout(() => setDevices(seed()), 1200)
    return () => clearTimeout(timer)
  }, [devices.length, pending])
  return <div className={SETTINGS_CARD_CLASS}><div className="p-4">
    <CodevalancheMobileBridgeDeviceList
      className="mt-0"
      devices={devices}
      isOnline={(device) => Date.now() - device.lastSeenAt <= 90_000}
      formatLastSeen={formatCodevalancheSettingsRelativeTime}
      busy={pending}
      onRename={async (deviceId, name) => {
        setDevices((current) => current.map((device) => device.deviceId === deviceId ? { ...device, name } : device))
        return null
      }}
      onRevoke={(deviceId) => run(() => setDevices((current) => current.filter((device) => device.deviceId !== deviceId)))}
      onRevokeAll={() => run(() => setDevices([]))}
    />
  </div></div>
}

type SettingsWorkspaceExample = { id: string; title: () => string; Preview: ComponentType }

export const settingsWorkspaceExamples = {
  projects: [
    { id: "settings-example-project-icon", title: () => studioT("studio.projectSettings.icon"), Preview: ProjectIconExample },
    { id: "settings-example-git", title: () => settingsT("settings.git.sectionTitle"), Preview: GitExample },
    { id: "settings-example-terminal", title: () => settingsT("settings.terminal.sectionTitle"), Preview: TerminalExample },
    { id: "settings-example-recipe", title: () => studioT("studio.recipes.title"), Preview: RecipeExample },
  ],
  archive: [
    { id: "settings-example-archive", title: () => settingsT("settings.navigation.appArchive"), Preview: ArchiveExample },
    { id: "settings-example-disk", title: () => settingsT("settings.diskSpace.title"), Preview: DiskExample },
    { id: "settings-example-import", title: () => settingsT("common.import"), Preview: ImportExample },
  ],
  about: [
    { id: "settings-example-about", title: () => settingsT("settings.about.title"), Preview: AboutExample },
    { id: "settings-example-setup", title: () => settingsT("settings.common.setupGuide"), Preview: SetupExample },
    { id: "settings-example-feedback", title: () => settingsT("settings.feedback.title"), Preview: FeedbackExample },
  ],
  connections: [
    { id: "settings-example-mobile-bridge-devices", title: () => settingsT("settings.connections.devicesThatCanControlThisPc"), Preview: MobileBridgeDevicesExample },
    { id: "settings-example-web-remote", title: () => studioT("webRemote.title"), Preview: WebRemoteExample },
  ],
} satisfies Partial<Record<"projects" | "archive" | "about" | "connections", readonly SettingsWorkspaceExample[]>>
