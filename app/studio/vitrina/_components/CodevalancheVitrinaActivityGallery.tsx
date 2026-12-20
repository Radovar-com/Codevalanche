"use client"

import { useLayoutEffect, useRef, useState, type ComponentProps } from "react"
import { Card } from "@/components/ui/card"
import { FileDiff, FolderOpen } from "@/components/ui/icons"
import { LoadingState } from "@/components/ui/screen-states"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { buildCodevalancheDiffStatsSnapshot } from "@/lib/codevalanche/workspace/diff-stats/buildDiffStats"
import type { CodevalancheActivityInboxItem } from "@/lib/codevalanche/workspace/workspaceActivityInbox"
import {
  CODEVALANCHE_ACTIVITY_INBOX_DEFAULT_PREFERENCES,
  isCodevalancheActivityInboxModuleVisible,
  setCodevalancheActivityInboxModuleVisible,
} from "@/lib/ui/activity-inbox-preferences"
import { CodevalancheStudioActivityPinnedMessages } from "../../_components/CodevalancheStudioActivityContextSections"
import {
  CodevalancheStudioActivityOutputsSection,
  CodevalancheStudioActivityPullRequestRows,
  CodevalancheStudioActivitySourcesSection,
  CodevalancheStudioActivitySubagentsSection,
} from "../../_components/CodevalancheStudioActivityConversationSections"
import { ActivityUnavailableRow } from "../../_components/CodevalancheStudioActivityGitSection"
import { CodevalancheStudioActivityInboxRows } from "../../_components/CodevalancheStudioActivityInbox"
import { CodevalancheStudioActivityEnvironmentRows } from "../../_components/CodevalancheStudioActivityEnvironmentRows"
import { CodevalancheStudioActivityLabeledSection } from "../../_components/CodevalancheStudioActivitySectionFrame"
import { CodevalancheStudioActivityRow } from "../../_components/CodevalancheStudioActivityRow"
import {
  CodevalancheActivityExtensions,
  CodevalancheStudioActivityPanelSurface,
  CodevalancheStudioActivityPanelToggle,
  CodevalancheStudioActivityRepositorySection,
  useCodevalancheActivityPanelReturnFocus,
} from "../../_components/CodevalancheStudioPinnedActivitySummary"
import { resolveCodevalancheStudioActivityPanelLayout, type CodevalancheStudioActivityPanelLayout } from "../../_components/codevalancheStudioActivityPanelLayout"
import { buildCodevalancheStudioEnvironmentActivityRows, type CodevalancheStudioEnvironmentActivitySnapshot } from "../../_components/codevalancheStudioEnvironmentActivityModel"

const PANEL_ID = "vitrina-activity-panel-preview"
const SETTINGS_ANCHOR = "settings-activity-module"
const SAMPLE_TIME = "2026-11-24T10:30:00.000Z"
const ROOT = "/example/atlas"
const REPOSITORY = { nameWithOwner: "example/atlas", url: "https://github.com/example/atlas" }
const PREVIEW_URL = "http://localhost:4173/"
const CHANGE_COUNTS = { added: 18, deleted: 4 }
const SNAPSHOT: CodevalancheStudioEnvironmentActivitySnapshot = {
  generatedAt: SAMPLE_TIME,
  isGitRepo: true,
  repositoryRoot: ROOT,
  branch: "main",
  detached: false,
  upstream: null,
  ahead: 0,
  behind: 0,
  additions: CHANGE_COUNTS.added,
  deletions: CHANGE_COUNTS.deleted,
  changedFileCount: 2,
  repository: REPOSITORY,
  diffStats: buildCodevalancheDiffStatsSnapshot({
    identity: "vitrina-activity-demo",
    scope: { kind: "local_repository", repositoryRoot: ROOT },
    sourceStatus: "available",
    sourceTotals: CHANGE_COUNTS,
    expectedFileCount: 2,
    untrackedFileCount: 0,
    entries: [
      { comparison: "unstaged", path: "src/checkout.ts", originPath: null, counts: { added: 12, deleted: 3 }, coverage: "complete" },
      { comparison: "unstaged", path: "tests/checkout.test.ts", originPath: null, counts: { added: 6, deleted: 1 }, coverage: "complete" },
    ],
  }),
}

const PULL_REQUESTS: ComponentProps<typeof CodevalancheStudioActivityPullRequestRows>["pullRequests"] = [
  { key: "checkout", url: REPOSITORY.url + "/pull/21", owner: "example", repository: "atlas", number: 21, state: { title: "Checkout", state: "open", draft: false } },
  { key: "tokens", url: REPOSITORY.url + "/pull/18", owner: "example", repository: "atlas", number: 18, state: { title: "Design tokens", state: "merged", draft: false } },
]

const OUTPUTS: ComponentProps<typeof CodevalancheStudioActivityOutputsSection>["outputs"] = [
  { key: "summary", kind: "file", path: "reports/checkout.md", label: "checkout.md" },
]

const SOURCES: ComponentProps<typeof CodevalancheStudioActivitySourcesSection>["sources"] = [
  { key: "checkout", kind: "file", path: "src/checkout.ts" },
  { key: "test", kind: "file", path: "tests/checkout.test.ts" },
  { key: "readme", kind: "file", path: "README.md" },
  { key: "website", kind: "link", label: "example.com", url: "https://example.com/" },
]

const PINS: ComponentProps<typeof CodevalancheStudioActivityPinnedMessages>["pins"] = [
  { id: "review", messageId: "review-message", label: "Review notes", done: false, available: true, createdAt: SAMPLE_TIME, updatedAt: SAMPLE_TIME },
  { id: "original", messageId: "original-message", label: "Original scope", done: false, available: false, createdAt: SAMPLE_TIME, updatedAt: SAMPLE_TIME },
]

const INBOX: CodevalancheActivityInboxItem[] = [
  { id: "audit", conversationId: "audit", conversationTitle: "Checkout review", status: "needs_attention", waitingFor: "input" },
  { id: "validate", conversationId: "validate", conversationTitle: "Run Playwright", status: "error" },
].map((item, index) => ({
  ...item,
  status: index === 0 ? "needs_attention" : "error",
  waitingFor: index === 0 ? "input" : undefined,
  href: "/studio?" + new URLSearchParams({ workspaceId: "vitrina", conversationId: item.conversationId }),
  workspaceId: "vitrina",
  workspaceName: "Atlas",
  runId: null,
  driverRunId: null,
  title: item.conversationTitle,
  detail: "",
  occurredAt: SAMPLE_TIME,
  lastActivityId: null,
  unread: true,
}))

const PREVIEW_SESSION: NonNullable<ComponentProps<typeof CodevalancheActivityExtensions>["previewSession"]> = {
  workspaceId: "vitrina", status: "running", url: PREVIEW_URL,
  port: 4173, pid: null, logPath: "", startedAt: SAMPLE_TIME, updatedAt: SAMPLE_TIME, error: null,
}

const COMPUTER_USE: NonNullable<ComponentProps<typeof CodevalancheActivityExtensions>["computerUseSession"]> = {
  sessionId: "vitrina", source: "native", status: "active", url: "about:blank",
  title: "Atlas", lastTool: "", updatedAt: SAMPLE_TIME, app: { id: "atlas", displayName: "Atlas" }, controlTier: "view_only",
}

export function CodevalancheVitrinaActivityGallery() {
  const { t } = useCodevalancheStudioLocalization()
  const rootRef = useRef<HTMLDivElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const menuRef = useRef<HTMLButtonElement | null>(null)
  const [open, setOpen] = useState(false)
  const [viewport, setViewport] = useState<CodevalancheStudioActivityPanelLayout | null>(null)
  const [preferences, setPreferences] = useState(CODEVALANCHE_ACTIVITY_INBOX_DEFAULT_PREFERENCES)
  const [pins, setPins] = useState(PINS)
  const [inbox, setInbox] = useState(INBOX)
  const [previewSession, setPreviewSession] = useState<typeof PREVIEW_SESSION | null>(PREVIEW_SESSION)
  const [computerUse, setComputerUse] = useState(COMPUTER_USE)
  const [pipVisible, setPipVisible] = useState(false)
  const [selection, setSelection] = useState<string | null>(null)
  const [retrying, setRetrying] = useState(false)

  useCodevalancheActivityPanelReturnFocus(open, rootRef, panelRef)
  useLayoutEffect(() => {
    if (!open) return
    const measure = () => {
      const anchor = rootRef.current?.getBoundingClientRect()
      if (!anchor) return
      setViewport(resolveCodevalancheStudioActivityPanelLayout({
        anchor,
        viewport: { width: window.innerWidth, height: window.innerHeight },
      }))
    }
    measure()
    window.addEventListener("resize", measure)
    window.addEventListener("scroll", measure, true)
    return () => {
      window.removeEventListener("resize", measure)
      window.removeEventListener("scroll", measure, true)
    }
  }, [open])

  const visible = (id: Parameters<typeof isCodevalancheActivityInboxModuleVisible>[1]) =>
    isCodevalancheActivityInboxModuleVisible(preferences, id)
  const localServers = previewSession ? [{ id: "atlas", label: "localhost:4173", detail: PREVIEW_URL, canStop: true }] : []
  const rows = buildCodevalancheStudioEnvironmentActivityRows({ snapshot: SNAPSHOT, localServerCount: localServers.length })
  function select(label: string) {
    setSelection(label)
    setOpen(false)
  }

  return (
    <section id="activity-panel" aria-labelledby="vitrina-activity-title" className="grid min-w-0 gap-4">
      <h2 id="vitrina-activity-title" className="text-platform-title font-semibold">{t("studio.core.activity")}</h2>
      <div className="grid min-w-0 items-start gap-3 sm:grid-cols-2">
        <Card id="activity-panel-preview" data-vitrina-example="">
          <div className="flex min-w-0 items-center justify-between gap-3">
            <h3 data-vitrina-example-title className="text-platform-label font-semibold">{t("studio.activity.inbox.panelSections")}</h3>
            <div ref={rootRef} className="relative shrink-0">
              <CodevalancheStudioActivityPanelToggle open={open} controls={PANEL_ID} onOpenChange={setOpen} />
            </div>
          </div>
          {selection ? <output className="mt-2 block break-all text-platform-caption text-[var(--cv-fg-muted)]">{selection}</output> : null}
        </Card>
        <Card id="activity-panel-read-states" data-vitrina-example="">
          <h3 data-vitrina-example-title className="text-platform-label font-semibold">{t("studio.core.environment")}</h3>
          <div className="mt-2">
            {retrying ? <LoadingState label={t("studio.core.loadingEnvironment")} rows={1} testId="activity-environment-loading" /> : null}
            {!retrying ? <ActivityUnavailableRow
              icon={<FileDiff aria-hidden className="size-[var(--cv-icon)]" />}
              label={t("studio.git.environmentUnavailable")}
              onRetry={() => setRetrying(true)}
            /> : null}
            {retrying ? <ActivityReadRetry onSettled={() => setRetrying(false)} /> : null}
          </div>
        </Card>
      </div>
      <CodevalancheStudioActivityPanelSurface
        id={PANEL_ID}
        open={open}
        onClose={() => setOpen(false)}
        rootRef={rootRef}
        panelRef={panelRef}
        panelViewport={viewport}
        menuRef={menuRef}
        preferences={preferences}
        onModuleChange={(id, checked) => setPreferences(previous => setCodevalancheActivityInboxModuleVisible(previous, id, checked))}
        onManageInSettings={() => {
          setOpen(false)
          window.location.hash = SETTINGS_ANCHOR
        }}
        status={inbox.length > 0 ? "attention" : previewSession || computerUse.status === "active" ? "running" : undefined}
      >
        {visible("pull_request") ? <CodevalancheStudioActivityLabeledSection label={t("studio.remaining.pullRequests")}>
          <CodevalancheStudioActivityPullRequestRows pullRequests={PULL_REQUESTS} onOpen={select} />
        </CodevalancheStudioActivityLabeledSection> : null}
        <CodevalancheStudioActivityLabeledSection label={t("studio.core.environment")}>
          <CodevalancheStudioActivityRow icon={<FolderOpen aria-hidden className="size-[var(--cv-icon)]" />} label="Atlas" title={ROOT} />
          <CodevalancheStudioActivityEnvironmentRows rows={rows} snapshot={SNAPSHOT} localServers={localServers}
            onStopPreview={() => setPreviewSession(null)} onOpenChanges={() => select(t("studio.controls.sidePanel.changes"))} parentOpen={open} />
        </CodevalancheStudioActivityLabeledSection>
        <CodevalancheStudioActivityRepositorySection repository={REPOSITORY} visible={visible("repository")} onOpen={select} />
        {visible("codevalanche_outputs") ? <CodevalancheStudioActivityOutputsSection outputs={OUTPUTS} onOpenFile={select} onOpenServer={select} /> : null}
        <CodevalancheStudioActivitySubagentsSection summary={{ done: 3, running: 1, failed: 0, stopped: 0, latestRunId: null, drivers: ["anthropic-cli", "codex"] }}
          onReveal={() => select(t("studio.activity.subagents"))} />
        <CodevalancheStudioActivitySourcesSection sources={SOURCES} onOpenFile={select} onOpenLink={select} />
        {open ? <CodevalancheStudioActivityInboxRows items={inbox} emptyListFocusRef={menuRef} onOpen={item => {
          setInbox(previous => previous.filter(entry => entry.id !== item.id))
          select(item.conversationTitle)
        }} /> : null}
        <CodevalancheStudioActivityPinnedMessages pins={pins} visible={visible("pinned_messages")} pending={false}
          onUpdate={(id, patch) => setPins(previous => previous.map(pin => pin.id === id ? { ...pin, ...patch } : pin))}
          onDelete={id => setPins(previous => previous.filter(pin => pin.id !== id))} />
        <CodevalancheActivityExtensions
          workspaceId="vitrina"
          preferences={preferences}
          background={[]}
          previewSession={previewSession}
          computerUseSession={computerUse}
          computerUsePipVisible={pipVisible}
          computerUseDecisionPending={false}
          onComputerUsePip={action => {
            if (action === "focus") select(t("studio.core.computerUsePictureInPicture"))
            else setPipVisible(action === "show")
          }}
          onComputerUseDecision={action => setComputerUse(previous => ({ ...previous, status: action === "deny" ? "stopped" : "active" }))}
          onStopComputerUse={() => {
            setComputerUse(previous => ({ ...previous, status: "stopped" }))
            setPipVisible(false)
          }}
          onStopPreview={() => setPreviewSession(null)}
          onOpenOutput={select}
          attentionItems={[]}
          runningItems={[]}
          onOpenBrowser={() => select(PREVIEW_URL)}
        />
      </CodevalancheStudioActivityPanelSurface>
    </section>
  )
}

function ActivityReadRetry({ onSettled }: { onSettled: () => void }) {
  useLayoutEffect(() => {
    const timer = window.setTimeout(onSettled, 900)
    return () => window.clearTimeout(timer)
  }, [onSettled])
  return null
}
