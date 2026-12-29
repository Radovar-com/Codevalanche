"use client"

import { useRef, useState, type FormEvent } from "react"
import { Button } from "@/components/ui/button"
import { ChipGroup } from "@/components/ui/chip-group"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import * as ContextMenu from "@/components/ui/context-menu"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Files, Star } from "@/components/ui/icons"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import {
  CODEVALANCHE_DESKTOP_AUTOMATION_DEFAULT_COOLDOWN_POLICY,
  CODEVALANCHE_DESKTOP_AUTOMATION_DEFAULT_RETRY_POLICY,
  type CodevalancheDesktopAutomationRun,
  type CodevalancheDesktopAutomationRunOutcome,
} from "@/lib/desktop/codevalancheDesktopAutomationTypes"
import type { CodevalancheWorkspaceConversationSummary } from "@/lib/codevalanche/workspace/workspaceConversationTypes"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes"
import { CodevalancheConversationOptionsContextMenu, CodevalancheConversationOptionsMenu } from "../../_components/CodevalancheConversationOptionsMenu"
import { CodevalancheStudioConversationRowView } from "../../_components/CodevalancheStudioConversationRowView"
import {
  BoardFrame,
  CodevalancheStudioConversationsBoardView,
  CodevalancheStudioProjectsBoardView,
  type CodevalancheStudioProjectBoardEntry,
} from "../../_components/CodevalancheStudioHomeBoards"
import { ProjectOptionsMenu } from "../../_components/CodevalancheStudioProjectOptionsMenu"
import { CodevalancheStudioProjectIconMark } from "../../_components/CodevalancheStudioProjectIcon"
import { CODEVALANCHE_STUDIO_DEFAULT_PROJECT_ICON_COLOR } from "../../_components/codevalancheStudioProjectIcons"
import { VisualBackdrop } from "../../_components/CodevalancheStudioVisualPicker"
import { CodevalancheStudioAutomationList } from "../../_components/codevalancheStudioAutomationList"
import type { CodevalancheStudioAutomationListItem } from "../../_components/codevalancheStudioAutomationsData"
import { CodevalancheStudioPagesBoardView } from "../../_components/CodevalancheStudioPagesBoard"
import type { CodevalancheStudioPageOrBoard } from "../../_components/codevalancheStudioPagesBoardModel"
import type { CodevalancheStudioBoardView } from "../../_components/codevalancheStudioBoardViewFormat"

const ANCHOR = "#workspace-cards"
const FIXTURE_TIME = "2026-11-26T09:00:00.000Z"
const FIXTURE_NOW = Date.parse(FIXTURE_TIME)

function noop() {}

function demoWorkspace(id: string, name: string): CodevalancheWorkspaceSummary {
  return {
    id, name, rootDir: "/vitrina-board", tenantId: "vitrina", ownerId: "vitrina",
    templateId: "general_code_project", slug: id, fidelityMode: "close", gitInitialized: false,
    createdAt: FIXTURE_TIME, updatedAt: FIXTURE_TIME, latestCommitSha: null, projectContextId: null,
  }
}

const initialProjects: CodevalancheStudioProjectBoardEntry[] = [
  { id: "preview-atlas", name: "Atlas", favorite: false, conversationCount: 4, lastActivityAt: FIXTURE_TIME, coordinator: true },
  { id: "preview-meridian", name: "Meridian", favorite: false, conversationCount: 7, lastActivityAt: null },
  { id: "preview-lumen", name: "Lumen", favorite: false, conversationCount: 2, lastActivityAt: null },
  { id: "preview-solstice", name: "Solstice", favorite: false, conversationCount: 3, lastActivityAt: null, archived: true },
]

function ProjectsExample() {
  const { t } = useCodevalancheStudioLocalization()
  const [projects, setProjects] = useState(initialProjects)
  const [view, setView] = useState<CodevalancheStudioBoardView>("grid")
  const [opened, setOpened] = useState<string | null>(null)
  const [renaming, setRenaming] = useState<CodevalancheStudioProjectBoardEntry | null>(null)
  const [draft, setDraft] = useState("")
  const [markRead, setMarkRead] = useState<ReadonlySet<string>>(new Set())
  const [removing, setRemoving] = useState<CodevalancheStudioProjectBoardEntry | null>(null)

  const update = (id: string, map: (entry: CodevalancheStudioProjectBoardEntry) => CodevalancheStudioProjectBoardEntry) =>
    setProjects(current => current.map(entry => entry.id === id ? map(entry) : entry))
  const toggleFavorite = (id: string) => update(id, entry => ({ ...entry, favorite: !entry.favorite }))
  const markProjectRead = (id: string) => setMarkRead(current => new Set([...current, id]))

  function rename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const name = draft.trim()
    if (!renaming || !name) return
    update(renaming.id, entry => ({ ...entry, name }))
    setRenaming(null)
  }

  return (
    <>
      <CodevalancheStudioProjectsBoardView
        embedded projects={projects} view={view} setView={setView}
        statusOf={id => ({
          waiting: id === "preview-atlas" && !markRead.has(id) ? 2 : 0,
          errors: id === "preview-lumen" ? 1 : 0,
          working: id === "preview-meridian",
        })}
        renderCover={item => item.id === "preview-atlas"
          ? <VisualBackdrop workspaceId={item.id} visual={{ kind: "motion", variant: "aurora" }} cover live={false} />
          : null}
        renderIcon={(item, size) => <CodevalancheStudioProjectIconMark
          icon={item.id === "preview-meridian" ? { kind: "icon", name: "layers", color: CODEVALANCHE_STUDIO_DEFAULT_PROJECT_ICON_COLOR } : null}
          size={size} fallbackName={item.name} />}
        onOpen={setOpened}
        onToggleFavorite={toggleFavorite}
        onUnarchive={async id => { update(id, entry => ({ ...entry, archived: false })); return true }}
        projectOptions={(id, open, onOpenChange) => {
          const item = projects.find(project => project.id === id)
          if (!item) return null
          return <ProjectOptionsMenu workspace={demoWorkspace(id, item.name)} pinned={item.favorite} open={open}
            onOpenChange={onOpenChange} favoriteMode onTogglePin={() => toggleFavorite(id)}
            onOpenInExplorer={noop}
            onRename={() => { setDraft(item.name); setRenaming(item) }}
            onMarkAllRead={() => markProjectRead(id)}
            onArchiveChats={() => { markProjectRead(id); update(id, entry => ({ ...entry, conversationCount: 0 })) }}
            onRemove={() => setRemoving(item)}
            preview={{ onArchive: () => update(id, entry => ({ ...entry, archived: true })) }}
          />
        }}
      />
      <p role="status" className="sr-only">{projects.find(item => item.id === opened)?.name}</p>
      <Dialog open={renaming !== null} onOpenChange={open => { if (!open) setRenaming(null) }}>
        <DialogContent closeLabel={t("studio.core.close")} className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("studio.core.renameProject")}</DialogTitle>
            <DialogDescription>{t("studio.core.changeTheNameShownInCodevalanche")}</DialogDescription>
          </DialogHeader>
          <form className="space-y-4" onSubmit={rename}>
            <Input autoFocus aria-label={t("studio.core.projectName")} value={draft} onChange={event => setDraft(event.target.value)} />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setRenaming(null)}>{t("studio.core.cancel")}</Button>
              <Button type="submit" disabled={!draft.trim() || draft === renaming?.name}>{t("studio.core.save")}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <ConfirmDialog open={removing !== null} onOpenChange={open => { if (!open) setRemoving(null) }}
        title={t("studio.controls.confirm.removeProjectTitle")} objectName={removing?.name}
        description={t("studio.controls.confirm.removeProjectDescription")}
        confirmLabel={t("studio.core.delete")} cancelLabel={t("studio.core.cancel")} isPending={false}
        onConfirm={() => {
          setProjects(current => current.filter(item => item.id !== removing?.id))
          setRemoving(null)
        }} />
    </>
  )
}

const taskWorkspace = { ...demoWorkspace("vitrina-tasks", "Vitrina"), reservedRole: "tasks_home" } as const
const taskFixtures = [
  { id: "preview-review", titleKey: "studio.remaining.reviewStagedChanges", provider: "anthropic", label: "Opus 5.5", waiting: true, working: false },
  { id: "preview-changes", titleKey: "studio.remaining.changedFiles", provider: "codex", label: "GPT-5.5", waiting: false, working: true },
  { id: "preview-summary", titleKey: "studio.handoff.summary", provider: "codex", label: "GPT-5.5", waiting: false, working: false },
  { id: "preview-automations", titleKey: "studio.boards.automationsSubtitle", provider: "anthropic", label: "Haiku 5.5", waiting: false, working: false },
  { id: "preview-drafts", titleKey: "studio.boards.conversations", provider: "anthropic", label: "Opus 5.5", waiting: false, working: false },
  { id: "preview-projects", titleKey: "studio.boards.projectsSubtitle", provider: "codex", label: "GPT-5.5", waiting: false, working: false },
  { id: "preview-pages", titleKey: "studio.boards.pagesSubtitle", provider: "codex", label: "GPT-5.5", waiting: false, working: false },
] as const

type TaskDraft = Pick<CodevalancheWorkspaceConversationSummary, "pinned" | "archived" | "readAt"> & { title?: string; deleted?: boolean }

function TasksExample() {
  const { t } = useCodevalancheStudioLocalization()
  const [opened, setOpened] = useState<string | null>(null)
  const [drafts, setDrafts] = useState<Partial<Record<string, TaskDraft>>>({})
  const conversations = taskFixtures.map((task): CodevalancheWorkspaceConversationSummary => ({
    id: task.id, workspaceId: taskWorkspace.id, title: t(task.titleKey), titleSource: "user",
    pinned: false, archived: false, createdAt: FIXTURE_TIME, updatedAt: FIXTURE_TIME,
    lastRunId: null, lastActivityId: task.id, lastActivityOrder: null, readAt: task.waiting ? null : FIXTURE_TIME,
    modelId: null, reasoningEffort: null, permissionMode: null, automationProvenance: null,
    archiveRecord: null, projectlessTaskBinding: null, deletedAt: null, forkedFromConversationId: null,
    forkedFromRunId: null, forkedFromMessageId: null, forkedAt: null, ...drafts[task.id],
  }))

  function patch(conversation: CodevalancheWorkspaceConversationSummary, update: Partial<TaskDraft>) {
    setDrafts(current => ({ ...current, [conversation.id]: {
      pinned: conversation.pinned, archived: conversation.archived, readAt: conversation.readAt,
      ...current[conversation.id], ...update,
    } }))
  }

  return (
    <CodevalancheStudioConversationsBoardView
      embedded creating={false}
      conversations={taskFixtures.flatMap((task, index) => {
        const conversation = conversations[index]!
        if (conversation.archived || drafts[task.id]?.deleted) return []
        const menuProps = {
          conversation, workspace: taskWorkspace, workspaceId: taskWorkspace.id, conversations,
          favoriteMode: true, isActive: opened === conversation.id, stillWorking: task.working,
          onPinnedChange: (pinned: boolean) => patch(conversation, { pinned }),
          onReadAtChange: (readAt: string | null) => patch(conversation, { readAt }),
          preview: {
            onRename: (title: string) => patch(conversation, { title }),
            onArchive: () => patch(conversation, { archived: true }),
            onDelete: () => patch(conversation, { deleted: true }),
          },
        }
        return [{
          key: task.id, title: conversation.title, updatedAt: conversation.updatedAt,
          waiting: task.waiting, working: task.working,
          card: <ContextMenu.Root>
            <ContextMenu.Trigger asChild><CodevalancheStudioConversationRowView presentation={{
              conversation, href: ANCHOR, tabIndex: -1, isActive: opened === task.id, isRouteActive: opened === task.id,
              agentDriverId: task.provider, modelLabel: task.label, branch: "main", boardCard: true,
              isUnread: conversation.readAt === null, isPinned: conversation.pinned,
              isAwaitingApproval: task.waiting, isRunning: task.working,
              onClick: event => { event.preventDefault(); setOpened(task.id) },
              actions: <div className="cv-sbc-acts">
                <Button variant="native" size="unstyled" type="button" tabIndex={-1} className="cv-sbc-act" aria-pressed={conversation.pinned}
                  aria-label={t(conversation.pinned ? "studio.boards.removeFavorite" : "studio.boards.addFavorite")}
                  onClick={() => patch(conversation, { pinned: !conversation.pinned })}>
                  <Star aria-hidden="true" fill={conversation.pinned ? "currentColor" : "none"} />
                </Button>
                <CodevalancheConversationOptionsMenu rowMenu triggerTabIndex={-1} {...menuProps} triggerClassName="cv-sbc-act h-6 w-6 rounded-[var(--cv-radius-control)]" />
              </div>,
            }} /></ContextMenu.Trigger>
            <CodevalancheConversationOptionsContextMenu {...menuProps} />
          </ContextMenu.Root>,
        }]
      })}
    />
  )
}

const automationIds = ["preview-schedule", "preview-review", "preview-failure", "preview-queued"] as const
const automationTitles = ["studio.remaining.reviewStagedChanges", "studio.remaining.changedFiles", "studio.handoff.summary", "studio.boards.conversations"] as const
type AutomationId = (typeof automationIds)[number]

function demoRun(automationId: string, outcome: CodevalancheDesktopAutomationRunOutcome, runId = `${automationId}-run`): CodevalancheDesktopAutomationRun {
  return {
    runId, automationId, triggerFired: "manual", startedAt: FIXTURE_TIME,
    finishedAt: outcome === "running" ? undefined : FIXTURE_TIME,
    outcome, mode: "local", findings: [], changedPaths: [],
  }
}

const firstRuns = {
  "preview-review": [demoRun("preview-review", "waiting_review")],
  "preview-failure": [demoRun("preview-failure", "failed")],
  "preview-queued": [{ ...demoRun("preview-queued", "running"), admissionState: "pending" }],
} satisfies Partial<Record<AutomationId, CodevalancheDesktopAutomationRun[]>>

function AutomationsExample() {
  const { t } = useCodevalancheStudioLocalization()
  const [runs, setRuns] = useState<Record<string, CodevalancheDesktopAutomationRun[]>>(firstRuns)
  const [enabled, setEnabled] = useState<Record<string, boolean>>({ "preview-failure": false })
  const [removed, setRemoved] = useState<ReadonlySet<AutomationId>>(new Set())
  const [expanded, setExpanded] = useState<string | null>(null)
  const [removing, setRemoving] = useState<CodevalancheStudioAutomationListItem | null>(null)
  const nextRun = useRef(0)

  const items = automationIds.flatMap((id, index): CodevalancheStudioAutomationListItem[] => {
    if (removed.has(id)) return []
    const lastRun = runs[id]?.[0] ?? null
    const running = lastRun?.outcome === "running"
    const active = enabled[id] ?? true
    const scheduled = id === "preview-schedule"
    return [{
      automation: {
        id, name: t(automationTitles[index]!), slug: id, instructions: "", description: "",
        workspaceId: "vitrina-automations", workspaceRoot: "/vitrina-board", executionLocality: "local",
        runMode: "local", trigger: scheduled ? { type: "schedule", preset: "weekly", weekday: 1, time: "09:00" } : { type: "manual" },
        modelId: "", connectionId: null, harnessId: null, reasoningEffort: null, enabled: active,
        retryPolicy: CODEVALANCHE_DESKTOP_AUTOMATION_DEFAULT_RETRY_POLICY, misfirePolicy: "skip",
        cooldown: CODEVALANCHE_DESKTOP_AUTOMATION_DEFAULT_COOLDOWN_POLICY,
        revision: 1, createdAt: FIXTURE_TIME, updatedAt: FIXTURE_TIME,
      },
      scheduleLabel: "", nextRunAt: scheduled && active ? "2026-11-30T09:00:00.000Z" : null,
      running, runningRunId: running ? lastRun.runId : null, admissionPending: lastRun?.admissionState === "pending",
      cancelRequested: false, lastRun, currentAttempt: 0,
      pendingRetry: null, retryAttemptsExhausted: false, cooldownUntil: null,
    }]
  })

  function start(item: CodevalancheStudioAutomationListItem) {
    const id = item.automation.id
    const run = demoRun(id, "running", `${id}-preview-${++nextRun.current}`)
    setRuns(current => ({ ...current, [id]: [run, ...(current[id] ?? [])] }))
  }

  function cancel(item: CodevalancheStudioAutomationListItem) {
    const id = item.automation.id
    setRuns(current => ({ ...current, [id]: (current[id] ?? []).map(run =>
      run.runId === item.runningRunId ? { ...run, outcome: "canceled", admissionState: undefined, finishedAt: FIXTURE_TIME } : run) }))
  }

  return (
    <BoardFrame embedded testId="vitrina-board-automations" title={t("studio.remaining.automations")} subtitle={t("studio.boards.automationsSubtitle")}>
      <CodevalancheStudioAutomationList
        items={items} models={[]} nowMs={FIXTURE_NOW} expandedRunsFor={expanded}
        expandedRuns={expanded ? runs[expanded] ?? [] : []}
        pendingRunId={null} pendingCancelId={null} pendingRetryRunId={null}
        confirmDeleteInline
        onToggleRuns={id => setExpanded(current => current === id ? null : id)}
        onToggleEnabled={(item, active) => setEnabled(current => ({ ...current, [item.automation.id]: active }))}
        onRunNow={start} onCancelRun={cancel} onRetryRun={start}
        onDelete={item => {
          const id = automationIds.find(value => value === item.automation.id)
          if (id) setRemoved(current => new Set([...current, id]))
        }}
        onUndoDelete={item => {
          const id = automationIds.find(value => value === item.automation.id)
          if (id) setRemoved(current => { const next = new Set(current); next.delete(id); return next })
        }}
        onOpenRun={noop}
      />
      <ConfirmDialog open={removing !== null} onOpenChange={open => { if (!open) setRemoving(null) }}
        title={t("studio.remaining.deleteAutomation")} objectName={removing?.automation.name}
        description={t("studio.automation.deleteDescription")} confirmLabel={t("studio.core.delete")} cancelLabel={t("studio.core.cancel")} isPending={false}
        onConfirm={() => {
          const id = automationIds.find(value => value === removing?.automation.id)
          if (id) setRemoved(current => new Set([...current, id]))
          setRemoving(null)
        }} />
    </BoardFrame>
  )
}

const demoPage = (workspaceId: string, projectName: string, title: string, hours: number): CodevalancheStudioPageOrBoard => ({
  kind: "page", key: `${workspaceId}:${title}`, workspaceId, projectName, title, searchText: title, conversationId: null,
  changedAt: new Date(Date.now() - hours * 3_600_000).toISOString(), page: { pageId: title, title, latestVersion: 1 },
})
const demoBoard = (): CodevalancheStudioPageOrBoard => ({
  kind: "board", key: "preview-meridian:board", workspaceId: "preview-meridian", projectName: "Meridian", title: "Checkout", searchText: "Checkout",
  conversationId: null, changedAt: new Date(Date.now() - 5 * 3_600_000).toISOString(),
  board: { boardId: "preview-board", title: "Checkout", version: 1, notes: [], frames: [] },
})
type PagesState = "ready" | "incomplete" | "loading" | "empty"

function PagesExample() {
  const { t } = useCodevalancheStudioLocalization()
  const [state, setState] = useState<PagesState>("ready")
  const [items] = useState(() => [demoPage("preview-atlas", "Atlas", "Roadmap", 1), demoBoard(), demoPage("preview-atlas", "Atlas", "Release notes", 30), demoPage("preview-lumen", "Lumen", "Landing", 80)])
  return <div className="grid min-w-0 gap-3">
    <ChipGroup<PagesState> value={state} onValueChange={setState} ariaLabel={t("studio.artifacts.pages")} options={[
      { value: "ready", label: t("studio.artifacts.pages") }, { value: "incomplete", label: t("studio.core.retry") },
      { value: "loading", label: t("studio.core.loading") }, { value: "empty", label: t("studio.boards.firstPagesTitle") },
    ]} />
    <CodevalancheStudioPagesBoardView key={state} embedded items={state === "loading" || state === "empty" ? [] : items}
      loading={state === "loading"} unreadProjects={state === "incomplete" ? ["Atlas"] : []} retry={() => setState("ready")} onOpen={noop}
      renderThumbnail={() => <Files className="cv-board-page-mark" />}
      renderIcon={item => <CodevalancheStudioProjectIconMark icon={null} fallbackName={item.projectName} size={16} />} />
  </div>
}

export function CodevalancheVitrinaBoardGallery() {
  const { t } = useCodevalancheStudioLocalization()
  const [revision, setRevision] = useState(0)
  return (
    <section id="workspace-cards" className="grid min-w-0 gap-4 scroll-mt-[var(--cv-space-8)]"
      aria-labelledby="vitrina-workspace-cards-title">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="vitrina-workspace-cards-title" className="text-platform-title font-semibold">
          {[t("studio.boards.projects"), t("studio.boards.conversations"), t("studio.artifacts.pages"), t("studio.remaining.automations")].join(" · ")}
        </h2>
        <Button variant="outline" size="sm" type="button" onClick={() => setRevision(current => current + 1)}>
          {t("studio.componentCopy.reset")}
        </Button>
      </div>
      <ProjectsExample key={`projects-${revision}`} />
      <TasksExample key={`tasks-${revision}`} />
      <PagesExample key={`pages-${revision}`} />
      <AutomationsExample key={`automations-${revision}`} />
    </section>
  )
}
