"use client"

import { workResultLabel } from "./runningWorkResultLabels.ts"
import { placeCodevalancheActivityMenuFrom } from "./codevalancheStudioActivityMenuPlacement.ts"
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { Bot, FileText, Globe, GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft, Link2 } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalanchePullRequestDetail } from "@/lib/codevalanche/workspace/git/prReadModel"
import { CodevalancheStudioActivityRow } from "./CodevalancheStudioActivityRow.tsx"
import { CodevalancheStudioActivityLabeledSection as LabeledSection } from "./CodevalancheStudioActivitySectionFrame"
import { ProviderIcon } from "./ProviderIcon"
import {
  loadCodevalancheAgentRunSteps,
  readCodevalancheAgentRunSteps,
  subscribeCodevalancheAgentRunSteps,
  readCodevalancheAgentRunStepsRecentSettlement,
} from "./codevalancheAgentRunStepsStore"
import {
  codevalancheActivityFileName,
  collectCodevalancheActivityRunTexts,
  collectCodevalancheActivitySources,
  extractCodevalancheActivityPullRequestRefs,
  resolveCodevalancheActivityConversationRuns,
  summarizeCodevalancheActivitySubagents,
  type CodevalancheActivityPullRequestRef,
  type CodevalancheActivitySource,
  type CodevalancheActivitySubagentSummary,
} from "./codevalancheStudioActivityConversationModel"
import { useCodevalancheSubagentSummariesForActivity } from "./codevalancheSubagentTranscriptStore"
import { requestCodevalancheWorkspace } from "./codevalancheStudioWorkspaceRequest.ts"
import { useCodevalancheRunningWorkConversationRun } from "./useCodevalancheRunningWork"
import { subscribeAgentChatRunBoundary } from "./containers/agentChatRunBoundarySignal.ts"

/** Runs read for one conversation: the most recent ones, newest last. */
const MAX_RUNS = 24
const MAX_PULL_REQUESTS = 5
const SOURCES_SHOWN = 3
const OUTPUT_FILES_SHOWN = 3

type PullRequestState = Pick<CodevalanchePullRequestDetail, "state" | "draft" | "title">
export type CodevalancheActivityConversationPullRequest = CodevalancheActivityPullRequestRef & { state: PullRequestState | null }

// A pull request's state is read once per opening of the panel.
const pullRequestStates = new Map<string, PullRequestState>()

export function useCodevalancheStudioActivityConversation(input: {
  workspaceId: string
  conversationId: string | null
  subject?: { tenantId: string; userId: string }
  open: boolean
  entries: readonly (Parameters<typeof resolveCodevalancheActivityConversationRuns>[0][number] & { body: string })[]
  /** `owner/name` of the workspace's GitHub remote; only its pull requests can be read. */
  repository: string | null
}) {
  const conversationKey = input.conversationId ? `${input.workspaceId}:${input.conversationId}` : null
  const { runId: liveRunId, sessionScope } = useCodevalancheRunningWorkConversationRun({
    workspaceId: input.workspaceId, conversationId: input.open ? input.conversationId : null, subject: input.subject,
  })
  const subscribeBoundary = useCallback((listener: () => void) => conversationKey && sessionScope
    ? subscribeAgentChatRunBoundary(conversationKey, listener) : () => {}, [conversationKey, sessionScope])
  const recentSettlement = useSyncExternalStore(subscribeBoundary, () => conversationKey && sessionScope
    ? readCodevalancheAgentRunStepsRecentSettlement(conversationKey, sessionScope) : null, () => null)
  const runs = useMemo(() => {
    const listed = resolveCodevalancheActivityConversationRuns(input.entries)
    for (const runId of [recentSettlement, liveRunId]) {
      if (runId && !listed.some((run) => run.runId === runId)) listed.push({ runId, messageId: "" })
    }
    return listed.slice(-MAX_RUNS)
  }, [input.entries, liveRunId, recentSettlement])
  const runKey = runs.map((run) => run.runId).join("|")

  // One subscription over every run of the conversation; a version number is the snapshot.
  // Only while the panel is open: closed, nothing below is on screen, and a
  // streaming run notified this whole summary (and its scan of every answer)
  // every 150 ms. Opening re-reads the store (performance audit, 7 Nov 2026).
  const version = useRef(0)
  const subscribe = useCallback((listener: () => void) => {
    const stops = input.open && runKey ? runKey.split("|").map((runId) => subscribeCodevalancheAgentRunSteps(runId, () => { version.current++; listener() })) : []
    return () => { for (const stop of stops) stop() }
  }, [input.open, runKey])
  const stepsVersion = useSyncExternalStore(subscribe, () => version.current, () => 0)

  useEffect(() => {
    if (!input.open || !runKey) return
    for (const runId of runKey.split("|")) void loadCodevalancheAgentRunSteps(runId, { runOver: runId !== liveRunId })
  }, [input.open, runKey, liveRunId])

  const snapshots = useMemo(() => {
    void stepsVersion
    void input.open
    return runs.map((run) => readCodevalancheAgentRunSteps(run.runId).snapshot)
  }, [runs, stepsVersion, input.open])

  const refs = useMemo(() => extractCodevalancheActivityPullRequestRefs([
    ...input.entries.filter((entry) => entry.kind === "agent").map((entry) => entry.body),
    ...snapshots.flatMap(collectCodevalancheActivityRunTexts),
  ]).slice(0, MAX_PULL_REQUESTS), [input.entries, snapshots])
  const sources = useMemo(() => collectCodevalancheActivitySources(snapshots), [snapshots])

  // Pull request states: read when the panel opens, for this repository only.
  const [stateVersion, setStateVersion] = useState(0)
  const repository = input.repository?.toLowerCase() ?? null
  const readableKey = refs.filter((ref) => `${ref.owner}/${ref.repository}`.toLowerCase() === repository).map((ref) => ref.number).join(",")
  useEffect(() => {
    if (!input.open || !readableKey) return
    const controller = new AbortController()
    for (const number of readableKey.split(",")) {
      void requestCodevalancheWorkspace(input.workspaceId, `/pull-requests/${number}`, { cache: "no-store", signal: controller.signal })
        .then(async (response) => {
          const body = await response.json() as { ok?: boolean; pullRequest?: CodevalanchePullRequestDetail }
          if (!response.ok || body.ok !== true || body.pullRequest?.number !== Number(number)) return
          pullRequestStates.set(`${input.workspaceId}#${number}`, { state: body.pullRequest.state, draft: body.pullRequest.draft, title: body.pullRequest.title })
          setStateVersion((value) => value + 1)
        })
        .catch(() => {})
    }
    return () => controller.abort()
  }, [input.open, input.workspaceId, readableKey])
  const pullRequests = useMemo<CodevalancheActivityConversationPullRequest[]>(() => {
    void stateVersion
    return refs.map((ref) => ({
      ...ref,
      state: `${ref.owner}/${ref.repository}`.toLowerCase() === repository ? pullRequestStates.get(`${input.workspaceId}#${ref.number}`) ?? null : null,
    }))
  }, [refs, repository, input.workspaceId, stateVersion])

  // Read only runs whose steps show a subagent or the current live run.
  const subagentRunKey = input.open ? runs.filter((run, index) => run.runId === liveRunId
    || snapshots[index]?.steps.some((step) => step.kind === "subagent")).map((run) => run.runId).join("|") : ""
  const settledRunKey = runs.filter((_, index) => snapshots[index]?.settled === true).map((run) => run.runId).join("|")
  const sharedSubagents = useCodevalancheSubagentSummariesForActivity(subagentRunKey, settledRunKey, stepsVersion)
  const subagents = useMemo(() => summarizeCodevalancheActivitySubagents(sharedSubagents), [sharedSubagents])
  const subagentMessageId = runs.find((run) => run.runId === subagents.latestRunId)?.messageId || null

  return { pullRequests, sources, subagents, subagentMessageId, conversationKey }
}

const STATE_PRESENTATION = {
  open: { Icon: GitPullRequest, color: "text-[var(--cv-success)]", key: "studio.activity.pullRequest.open" },
  merged: { Icon: GitMerge, color: "text-[var(--codevalanche-group-purple)]", key: "studio.activity.pullRequest.merged" },
  draft: { Icon: GitPullRequestDraft, color: "text-[var(--cv-fg-muted)]", key: "studio.activity.pullRequest.draft" },
  closed: { Icon: GitPullRequestClosed, color: "text-[var(--cv-danger)]", key: "studio.activity.pullRequest.closed" },
} as const

function presentState(state: PullRequestState | null) {
  if (!state) return null
  return STATE_PRESENTATION[state.state === "open" && state.draft ? "draft" : state.state]
}

/** The conversation's pull requests: one row each, a click opens it on GitHub. */
export function CodevalancheStudioActivityPullRequestRows(input: {
  pullRequests: readonly CodevalancheActivityConversationPullRequest[]
  onOpen: (url: string) => void
}) {
  return <>{input.pullRequests.map((pullRequest) => {
    const presentation = presentState(pullRequest.state)
    const Icon = presentation?.Icon ?? GitPullRequest
    const name = `${pullRequest.owner}/${pullRequest.repository}#${pullRequest.number}`
    return <CodevalancheStudioActivityRow key={pullRequest.key}
      data-testid="activity-conversation-pull-request"
      data-state={presentation ? presentation.key.split(".").pop() : "unknown"}
      icon={<Icon aria-hidden className={"size-[var(--cv-icon)] " + (presentation?.color ?? "")} />}
      label={pullRequest.state?.title || `${pullRequest.owner}/${pullRequest.repository}`}
      trailing={<span className="rounded-[var(--cv-radius-control)] bg-[color-mix(in_srgb,var(--cv-fg-muted)_12%,transparent)] px-1 font-mono text-[11px] text-[var(--cv-fg-secondary)]">{`#${pullRequest.number}`}</span>}
      external
      aria-label={[pullRequest.state?.title || name, presentation ? studioT(presentation.key) : null, studioT("studio.activity.openOnGitHub")].filter(Boolean).join(", ")}
      title={`${name} · ${studioT("studio.activity.openOnGitHub")}`}
      onClick={() => input.onOpen(pullRequest.url)} />
  })}</>
}

export type CodevalancheActivityOutput =
  | { kind: "server"; key: string; url: string; label: string }
  | { kind: "file"; key: string; path: string; label: string }

/** "View all": the whole list behind a section that shows its latest three. */
function ActivityViewAll(input: {
  testId: string
  items: readonly { key: string; title: string; label: string; link: boolean; onSelect: () => void }[]
}) {
  const viewAllRef = useRef<HTMLButtonElement | null>(null)
  const [viewAllPlace, setViewAllPlace] = useState<{ side: "left" | "right" | "bottom"; sideOffset: number }>({ side: "bottom", sideOffset: 4 })
  return <DropdownMenu onOpenChange={(nextOpen) => {
    if (nextOpen) setViewAllPlace(placeCodevalancheActivityMenuFrom(viewAllRef.current, 238))
  }}>
    <DropdownMenuTrigger asChild>
      <Button ref={viewAllRef} variant="native" size="unstyled" type="button" data-testid={`${input.testId}-view-all`}
        className="text-[11px] font-medium text-[var(--cv-fg-muted)] transition-colors ui-hover-surface ui-hover-ink">{studioT("studio.activity.viewAll")}</Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent side={viewAllPlace.side} align={viewAllPlace.side === "bottom" ? "end" : "start"} sideOffset={viewAllPlace.sideOffset} collisionPadding={8} data-codevalanche-activity-portal data-testid={`${input.testId}-all`}
      className="max-h-56 w-[238px] max-w-[calc(100vw-1rem)] overflow-y-auto rounded-[var(--cv-radius-panel)] p-1">
      {input.items.map((item) => <DropdownMenuItem key={item.key} className="min-h-[26px] rounded-cv-control py-1 text-platform-caption" title={item.title} onSelect={item.onSelect}>
        {item.link ? <Link2 aria-hidden className="size-[var(--cv-icon)]" /> : <FileText aria-hidden className="size-[var(--cv-icon)]" />}
        <span className="min-w-0 flex-1 truncate">{item.label}</span>
      </DropdownMenuItem>)}
    </DropdownMenuContent>
  </DropdownMenu>
}

/** What the conversation produced: running local servers and the files it wrote, the latest three, then the whole list. */
export function CodevalancheStudioActivityOutputsSection(input: {
  outputs: readonly CodevalancheActivityOutput[]
  onOpenServer: (url: string) => void
  onOpenFile: (path: string) => void
}) {
  if (input.outputs.length === 0) return null
  const files = input.outputs.flatMap((output) => output.kind === "file" ? [output] : [])
  const viewAll = files.length > OUTPUT_FILES_SHOWN ? <ActivityViewAll testId="activity-outputs" items={files.map((file) => ({
    key: file.key, title: file.path, label: file.path, link: false, onSelect: () => input.onOpenFile(file.path),
  }))} /> : undefined
  return <LabeledSection label={studioT("studio.activity.outputs")} headerAction={viewAll}>
    {input.outputs.filter((output) => output.kind === "server" || files.indexOf(output) < OUTPUT_FILES_SHOWN).map((output) => output.kind === "server"
      ? <CodevalancheStudioActivityRow key={output.key} data-testid="activity-output-server" icon={<Globe aria-hidden className="size-[var(--cv-icon)]" />}
        label={<span className="font-mono text-[11.5px]">{output.label}</span>} title={output.url} external onClick={() => input.onOpenServer(output.url)} />
      : <CodevalancheStudioActivityRow key={output.key} data-testid="activity-output-file" icon={<FileText aria-hidden className="size-[var(--cv-icon)]" />}
        label={output.label} title={output.path} onClick={() => input.onOpenFile(output.path)} />)}
  </LabeledSection>
}

/** One row: who worked (their providers) and how many are done or still running. */
export function CodevalancheStudioActivitySubagentsSection(input: {
  summary: CodevalancheActivitySubagentSummary
  onReveal: (() => void) | null
}) {
  const { done, running, failed, stopped, drivers } = input.summary
  if (done + running + failed + stopped === 0) return null
  const icons = <span className="flex items-center">{drivers.map((driver, index) => <span key={driver}
    className={"flex size-[var(--cv-icon-lg)] items-center justify-center rounded-full border border-[var(--cv-surface)] bg-[var(--cv-surface-hover)]" + (index ? " -ms-2" : "")}>
    <ProviderIcon provider={driver} className="size-[var(--cv-icon)]" /></span>)}</span>
  const label = workResultLabel(studioT, input.summary)
  return <LabeledSection label={studioT("studio.activity.subagents")}>
    <CodevalancheStudioActivityRow data-testid="activity-subagents" icon={<Bot aria-hidden className="size-[var(--cv-icon)]" />}
      label={label}
      wrapLabel title={label}
      value={drivers.length ? icons : undefined}
      onClick={input.onReveal ?? undefined} />
  </LabeledSection>
}

/** Files and pages the conversation used: the latest three, then the whole list. */
export function CodevalancheStudioActivitySourcesSection(input: {
  sources: readonly CodevalancheActivitySource[]
  onOpenFile: (path: string) => void
  onOpenLink: (url: string) => void
}) {
  if (input.sources.length === 0) return null
  const open = (source: CodevalancheActivitySource) => source.kind === "file" ? input.onOpenFile(source.path) : input.onOpenLink(source.url)
  const row = (source: CodevalancheActivitySource) => source.kind === "file"
    ? <CodevalancheStudioActivityRow key={source.key} data-testid="activity-source" icon={<FileText aria-hidden className="size-[var(--cv-icon)]" />}
      label={codevalancheActivityFileName(source.path)} title={source.path} onClick={() => open(source)} />
    : <CodevalancheStudioActivityRow key={source.key} data-testid="activity-source" icon={<Link2 aria-hidden className="size-[var(--cv-icon)]" />}
      label={source.label} title={source.url} external onClick={() => open(source)} />
  const viewAll = input.sources.length > SOURCES_SHOWN ? <ActivityViewAll testId="activity-sources" items={input.sources.map((source) => ({
    key: source.key, title: source.kind === "file" ? source.path : source.url, label: source.kind === "file" ? source.path : source.label, link: source.kind !== "file", onSelect: () => open(source),
  }))} /> : undefined
  return <LabeledSection label={studioT("studio.activity.sources")} headerAction={viewAll}>
    {input.sources.slice(0, SOURCES_SHOWN).map(row)}
  </LabeledSection>
}
