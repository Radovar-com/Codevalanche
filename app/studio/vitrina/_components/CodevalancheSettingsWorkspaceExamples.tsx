"use client"

import { useEffect, useRef, useState, type ComponentProps, type ComponentType } from "react"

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
import { CodevalancheRemotePcConnect, CodevalancheRemotePcList, describeCodevalancheRemotePcConnectError, type CodevalancheRemotePcConnectPhase } from "@/app/studio/settings/_components/CodevalancheRemotePcList"
import { CodevalancheStudioRemoteConversationView, CodevalancheStudioRemotePcConversationListView, CodevalancheStudioRemotePcPickerView } from "@/app/studio/_components/CodevalancheStudioRemotePcViews"
import type { CodevalancheRemotePcRow } from "@/lib/desktop/codevalancheRemotePcs"
import type { CodevalancheStudioRemoteRun } from "@/app/studio/_components/codevalancheStudioRemotePcRuns"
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
import { CodevalancheStudioRunOnPickerView, type CodevalancheStudioRunOn } from "@/app/studio/_components/CodevalancheStudioRunOnPicker"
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
  { deviceId: "dev_0000000000000004", name: "Office PC", createdAt: 0, lastSeenAt: 0, deviceKind: "pc", approval: "pending", matchNumber: "0427" },
]

/** Devices screen: one online phone, one silent phone, one browser and a PC waiting for approval; rename, revoke, Allow and Refuse work on the sample. */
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
      onApprove={(deviceId) => run(() => setDevices((current) => current.map((device) => {
        if (device.deviceId !== deviceId) return device
        const { approval: _approval, matchNumber: _matchNumber, ...allowed } = device
        return allowed
      })))}
    />
  </div></div>
}

// Several PCs (part 4): sample computers with every state the list can show.
const SAMPLE_LOAD_AT = Date.parse(SAMPLE_TIME)
const SAMPLE_REMOTE_PCS: CodevalancheRemotePcRow[] = [
  { id: "0123456789abcdef", name: "Birou", state: "connected", route: "home", load: { overall: "elevated", cpuPercent: 93, memoryAvailableBytes: 4 * 1024 ** 3, memoryTotalBytes: 16 * 1024 ** 3, receivedAt: SAMPLE_LOAD_AT, heaviest: "Refactor the parser" } },
  { id: "0123456789abcde1", name: "Laptop", state: "connected", route: "internet", load: { overall: "none", cpuPercent: 12, memoryAvailableBytes: 9 * 1024 ** 3, memoryTotalBytes: 16 * 1024 ** 3, receivedAt: SAMPLE_LOAD_AT } },
  { id: "0123456789abcde2", name: "Atelier", state: "reconnecting", lostAt: SAMPLE_LOAD_AT },
  { id: "0123456789abcde3", name: "Studio", state: "waitingForApproval", matchNumber: "4821" },
  { id: "0123456789abcde4", name: "Vechi", state: "offline", lastSeenAt: SAMPLE_LOAD_AT - 86_400_000 },
  { id: "0123456789abcde5", name: "Server", state: "turnedOffOnHost" },
]

function RemotePcListExample() {
  const { pending, run } = useSampleAction()
  const [pcs, setPcs] = useState(SAMPLE_REMOTE_PCS)
  // Remove here plays the case where the other PC did not confirm (Settings shows the same line).
  const [notice, setNotice] = useState<string | null>(null)
  useEffect(() => {
    if (pcs.length > 0 || pending) return
    const timer = setTimeout(() => setPcs(SAMPLE_REMOTE_PCS), 1200)
    return () => clearTimeout(timer)
  }, [pcs.length, pending])
  return <div className={SETTINGS_CARD_CLASS}><div className="p-4">
    <CodevalancheRemotePcList
      pcs={pcs}
      now={SAMPLE_LOAD_AT + 4_000}
      busy={pending}
      onRename={async (pcId, name) => { setPcs((current) => current.map((pc) => pc.id === pcId ? { ...pc, name } : pc)); return null }}
      onForget={(pcId) => run(() => {
        const name = pcs.find((pc) => pc.id === pcId)?.name ?? ""
        setPcs((current) => current.filter((pc) => pc.id !== pcId))
        setNotice(settingsT("settings.remotePcs.removedNotTold", { name }))
      })}
    />
    {notice ? <p role="status" className="mt-2 text-platform-caption text-[var(--cv-fg-muted)]" data-testid="codevalanche-remote-pc-removed-note">{notice}</p> : null}
  </div></div>
}

/** Paste a key (any text; "old" shows the expired sentence), wait with the number, then connected. */
function RemotePcConnectExample() {
  const [phase, setPhase] = useState<CodevalancheRemotePcConnectPhase>({ kind: "closed" })
  const waiting: CodevalancheRemotePcRow = { id: "0123456789abcdef", name: "Birou", state: "waitingForApproval", matchNumber: "4821" }
  useEffect(() => {
    if (phase.kind !== "waiting") return
    const timer = setTimeout(() => setPhase({ kind: "ended", pc: { id: waiting.id, name: waiting.name, state: "connected", route: "home" } }), 4000)
    return () => clearTimeout(timer)
  }, [phase.kind])
  return <div className={SETTINGS_CARD_CLASS}><div className="p-4">
    <CodevalancheRemotePcConnect
      phase={phase}
      onOpen={() => setPhase({ kind: "paste", error: null, working: false })}
      onClose={() => setPhase({ kind: "closed" })}
      onSubmit={(key) => {
        setPhase({ kind: "paste", error: null, working: true })
        setTimeout(() => setPhase(key.trim().toLowerCase() === "old"
          ? { kind: "paste", error: describeCodevalancheRemotePcConnectError("pc_key_expired"), working: false }
          : { kind: "waiting", pc: waiting }), SAMPLE_ACTION_MS)
      }}
    />
  </div></div>
}

const SAMPLE_REMOTE_MESSAGES = [
  { id: "m1", role: "user" as const, body: "Why does the parser fail on the last line?" },
  { id: "m2", role: "assistant" as const, body: "The tokenizer stops one character early. I fixed the bound and added a test." },
]

/** The sidebar picker, the other PC's list and its read-only conversation, side by side. */
function RemotePcStudioExample() {
  const [selected, setSelected] = useState<string | null>("0123456789abcdef")
  const [open, setOpen] = useState<string | null>("c1")
  const pc = SAMPLE_REMOTE_PCS.find((row) => row.id === selected) ?? null
  const conversations = [
    { id: "c1", workspaceId: "w1", title: "Fix the parser", updatedAt: SAMPLE_TIME, messages: SAMPLE_REMOTE_MESSAGES },
    { id: "c2", workspaceId: "w1", title: "Release notes", updatedAt: SAMPLE_TIME, messages: [] },
  ]
  const chosen = conversations.find((row) => row.id === open)
  return <div className={`${SETTINGS_CARD_CLASS} flex flex-col overflow-hidden sm:h-105 sm:flex-row`}>
    <div className="flex shrink-0 flex-col border-b border-[var(--cv-border-subtle)] py-2 sm:w-64 sm:border-b-0 sm:border-e">
      <div className="px-2 pb-1">
        <CodevalancheStudioRemotePcPickerView pcs={SAMPLE_REMOTE_PCS} selectedId={selected} now={SAMPLE_LOAD_AT + 4_000} onSelect={setSelected} onManage={() => undefined} />
      </div>
      {pc ? <CodevalancheStudioRemotePcConversationListView
        pc={pc}
        catalog={pc.state === "connected" ? { status: "ready", workspaces: [{ id: "w1", name: "creator" }], conversations } : null}
        selectedConversationId={open}
        onOpen={setOpen}
        onBack={() => setSelected(null)}
      /> : null}
    </div>
    <div className="relative flex min-h-80 min-w-0 flex-1 flex-col">
      {pc && chosen && pc.state === "connected" ? <RemotePcLiveConversation pc={pc} title={chosen.title} messages={chosen.messages} initial={REMOTE_RUN_IDLE} /> : null}
    </div>
  </div>
}

// Several PCs (part 5): a conversation on another PC takes a message, Stop,
// approvals and questions. The samples move on their own as the real one does.
const REMOTE_RUN_IDLE: CodevalancheStudioRemoteRun = { prompt: null, sending: false, runId: null, answer: "", approval: null, question: null, pending: null, note: null, answering: false, placed: null }
const REMOTE_PROMPT = "Run the tests and fix what fails."
const REMOTE_RUN_APPROVAL: CodevalancheStudioRemoteRun = {
  ...REMOTE_RUN_IDLE, prompt: REMOTE_PROMPT, runId: "run_1", answer: "I will run the test suite first.",
  approval: { approvalId: "ap_1", allowAlways: true, title: "Run a command", command: "npm test -- parser" },
}
const REMOTE_RUN_QUESTION: CodevalancheStudioRemoteRun = {
  ...REMOTE_RUN_IDLE, prompt: REMOTE_PROMPT, runId: "run_1", answer: "Two tests fail for different reasons.", placed: "leastBusy",
  question: { requestId: "q_1", questions: [{ id: "q", prompt: "Which one should I fix first?", multiSelect: false, allowOther: true, options: [{ id: "a", label: "parser.test.ts", description: "The last line is cut off" }, { id: "b", label: "lexer.test.ts" }] }] },
}
const REMOTE_RUN_PENDING: CodevalancheStudioRemoteRun = { ...REMOTE_RUN_IDLE, prompt: REMOTE_PROMPT, pending: { commandId: "cmd_sample000" } }

function RemotePcLiveConversation({ pc, title, messages, initial }: {
  pc: CodevalancheRemotePcRow
  title: string
  messages: ComponentProps<typeof CodevalancheStudioRemoteConversationView>["messages"]
  initial: CodevalancheStudioRemoteRun
}) {
  const [run, setRun] = useState(initial)
  const [draft, setDraft] = useState("")
  const working = (answer: string) => setRun((current) => ({ ...current, sending: false, pending: null, runId: "run_1", answer, approval: null, question: null, answering: false }))
  const later = (action: () => void) => { setTimeout(action, SAMPLE_ACTION_MS) }
  return <CodevalancheStudioRemoteConversationView pc={pc} title={title} messages={messages} run={run} draft={draft} actions={{
    onDraftChange: setDraft,
    onSend: () => { setRun({ ...REMOTE_RUN_IDLE, prompt: draft.trim(), sending: true }); setDraft(""); later(() => working("")) },
    onStop: () => { setRun((current) => ({ ...current, answering: true })); later(() => setRun({ ...REMOTE_RUN_IDLE, note: "stopped" })) },
    onResend: () => { setRun((current) => ({ ...current, sending: true })); later(() => working("")) },
    onDiscard: () => { setDraft(run.prompt ?? ""); setRun(REMOTE_RUN_IDLE) },
    onApproval: () => { setRun((current) => ({ ...current, answering: true })); later(() => working(`${run.answer}\n\nAll 48 tests pass.`)) },
    onAnswer: () => { setRun((current) => ({ ...current, answering: true })); later(() => working(`${run.answer}\n\nFixing parser.test.ts first.`)) },
  }} />
}

function RemotePcLiveExample({ initial }: { initial: CodevalancheStudioRemoteRun }) {
  const pc = SAMPLE_REMOTE_PCS[0]
  return <div className={`${SETTINGS_CARD_CLASS} relative flex min-h-105 flex-col overflow-hidden`}>
    <RemotePcLiveConversation pc={pc} title="Fix the parser" messages={SAMPLE_REMOTE_MESSAGES} initial={initial} />
  </div>
}

const RemotePcApprovalExample = () => <RemotePcLiveExample initial={REMOTE_RUN_APPROVAL} />
const RemotePcQuestionExample = () => <RemotePcLiveExample initial={REMOTE_RUN_QUESTION} />
const RemotePcPendingExample = () => <RemotePcLiveExample initial={REMOTE_RUN_PENDING} />
const RemotePcOfflineExample = () => <div className={`${SETTINGS_CARD_CLASS} relative flex min-h-80 flex-col overflow-hidden`}>
  <RemotePcLiveConversation pc={SAMPLE_REMOTE_PCS[2]} title="Fix the parser" messages={SAMPLE_REMOTE_MESSAGES} initial={REMOTE_RUN_IDLE} />
</div>

function RemotePcRunOnExample() {
  const [value, setValue] = useState<CodevalancheStudioRunOn>("auto")
  return <div className={`${SETTINGS_CARD_CLASS} flex flex-col gap-3 p-4`}>
    <div className="flex items-center gap-2">
      <CodevalancheStudioRunOnPickerView pcs={SAMPLE_REMOTE_PCS.filter((pc) => pc.state === "connected")} value={value} onChange={setValue} />
    </div>
    <p className="text-platform-caption text-[var(--cv-fg-muted)]">
      {settingsT("settings.remotePcs.placed.leastBusy", { name: SAMPLE_REMOTE_PCS[0].name })}
    </p>
  </div>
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
    { id: "settings-example-remote-pcs", title: () => settingsT("settings.remotePcs.title"), Preview: RemotePcListExample },
    { id: "settings-example-remote-pc-connect", title: () => settingsT("settings.remotePcs.connect"), Preview: RemotePcConnectExample },
    { id: "settings-example-remote-pc-studio", title: () => settingsT("settings.remotePcs.conversations"), Preview: RemotePcStudioExample },
    { id: "settings-example-remote-pc-approval", title: () => settingsT("settings.remotePcs.approval.title", { name: SAMPLE_REMOTE_PCS[0].name }), Preview: RemotePcApprovalExample },
    { id: "settings-example-remote-pc-question", title: () => settingsT("settings.remotePcs.question.title", { name: SAMPLE_REMOTE_PCS[0].name }), Preview: RemotePcQuestionExample },
    { id: "settings-example-remote-pc-pending", title: () => settingsT("settings.remotePcs.pendingSend", { name: SAMPLE_REMOTE_PCS[0].name }), Preview: RemotePcPendingExample },
    { id: "settings-example-remote-pc-run-on", title: () => settingsT("settings.remotePcs.runOn.label"), Preview: RemotePcRunOnExample },
    { id: "settings-example-remote-pc-offline", title: () => settingsT("settings.remotePcs.waitsForConnection", { name: SAMPLE_REMOTE_PCS[2].name }), Preview: RemotePcOfflineExample },
  ],
} satisfies Partial<Record<"projects" | "archive" | "about" | "connections", readonly SettingsWorkspaceExample[]>>
