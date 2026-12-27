"use client"
import { readEffectiveGitSettings } from "../../../lib/codevalanche/workspace/git/readGitPreferences.ts"
import { gitReadMethod, gitViews } from "../../../lib/generated/contracts/workspace-routes/git-reads.ts"

import { Spinner } from "@/app/_components/Spinner"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Button } from "@/components/ui/button"
import { Banner } from "@/components/ui/banner"
import { Card } from "@/components/ui/card"
import { EmptyState } from "@/components/ui/screen-states"
import { SkeletonRegion, SkeletonRow } from "@/components/ui/skeleton"
import { formatCodevalancheStudioDateTime, translateCodevalancheStudio as studioT, type CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { placeCodevalancheActivityMenuFrom } from "./codevalancheStudioActivityMenuPlacement.ts"
import { Warning, Check, GitBranch, GitCommitHorizontal as GitCommit, GitPullRequest, GitPullRequestDraft, Laptop, MessageSquare, Ellipsis as MoreHorizontal, RefreshCw, CloudUpload as UploadCloud, CloudDownload as DownloadCloud, Wrench } from "@/components/ui/icons"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { codevalancheActivityInboxModuleOccupies } from "@/lib/ui/activity-inbox-occupancy.ts"
import { CodevalancheStudioActivityLabeledSection } from "./CodevalancheStudioActivitySectionFrame"
import { CodevalancheStudioActivityRow } from "./CodevalancheStudioActivityRow"
import { CodevalancheStudioActivityPullRequestRows, type CodevalancheActivityConversationPullRequest } from "./CodevalancheStudioActivityConversationSections.tsx"
import { openCodevalancheStudioExternalUrl } from "./codevalancheStudioExternalLinkOpen"
import {
  buildCodevalancheStudioActivityPullRequestFixPrompt,
  CODEVALANCHE_STUDIO_ACTIVITY_FIX_PULL_REQUEST_EVENT,
  resolveCodevalancheStudioActivityBranchCreation,
  resolveCodevalancheStudioActivityGitActionAffordance,
  resolveCodevalancheStudioActivityGitActionGate,
  resolveCodevalancheStudioActivityVisibleGitActions,
} from "./codevalancheStudioActivityGitModel.ts"
import { selectCodevalancheStudioServerOnlyBranches } from "./codevalancheStudioGitBranchesModel.ts"
import { useCodevalancheStudioActivityGit, type CodevalancheStudioActivityGitMutationInput } from "./useCodevalancheStudioActivityGit.ts"
import { useOptionalCodevalancheStudioActivitySnapshot } from "./codevalancheStudioActivitySnapshot.tsx"
import { useCodevalancheStudioNativeActivityPullRequest } from "./useCodevalancheStudioNativeActivityPullRequest.ts"
import type { CodevalancheWorkspaceActivityPullRequestCheck, CodevalancheWorkspaceActivityPullRequestReadModel } from "@/lib/codevalanche/workspace/workspaceActivityPullRequest.ts"
import { formatCodevalancheStudioClockTime } from "./codevalancheStudioChatTimelineFormat.ts"
import { useCodevalancheStudioAgentCopyConversation } from "./codevalancheStudioAgentCopyScope.ts"
import { requestCodevalancheWorkspace } from "./codevalancheStudioWorkspaceRequest.ts"

type ActivityGitProps = { workspaceId: string; enabled?: boolean }

export function CodevalancheDefaultBranchQuestion(input: { readonly branch: string }) {
  return <p>{studioT("studio.git.defaultBranchConfirm", { branch: input.branch })}</p>
}

export function CodevalancheStudioActivityGitSection(input: ActivityGitProps) {
  // A default-branch confirmation and its message belong to this particular copy.
  const copy = useCodevalancheStudioAgentCopyConversation(input.workspaceId)
  const repository = useOptionalCodevalancheStudioActivitySnapshot()?.snapshot?.git
  const key = JSON.stringify([input.workspaceId, copy, repository?.repositoryRoot, repository?.currentBranch])
  return <ActivityGitControls key={key} {...input} />
}

function ActivityGitControls({ workspaceId, enabled = true }: ActivityGitProps) {
  const git = useCodevalancheStudioActivityGit({ workspaceId, enabled, readPullRequest: false })
  const state = git.client.repository
  const [commitMessage, setCommitMessage] = useState("")
  const [commitEditor, setCommitEditor] = useState<"closed" | "editing" | "restoring-trigger">("closed")
  const commitOpen = commitEditor === "editing"
  const commitTrigger = useRef<HTMLButtonElement>(null)
  const commitField = useRef<HTMLTextAreaElement>(null)
  const commitForm = useRef<HTMLFormElement>(null)
  const confirmation = useRef<HTMLDivElement>(null)
  const [branchName, setBranchName] = useState("")
  const [branchOpen, setBranchOpen] = useState(false)
  const [branchPlace, setBranchPlace] = useState<{ side: "left" | "right" | "bottom"; sideOffset: number }>({ side: "bottom", sideOffset: 4 })
  const [actionsPlace, setActionsPlace] = useState<{ side: "left" | "right" | "bottom"; sideOffset: number }>({ side: "bottom", sideOffset: 4 })
  const actionsTrigger = useRef<HTMLButtonElement>(null)
  const branchTrigger = useRef<HTMLButtonElement>(null)
  const [branchWidth, setBranchWidth] = useState<number>()
  const target = state?.initialized ? {
    expectedRepositoryRoot: state.repositoryRoot ?? undefined,
    expectedBranch: state.currentBranch,
    expectedHeadSha: state.headSha,
  } : null
  type Target = NonNullable<typeof target>
  const [pendingMutation, setPendingMutation] = useState<{ mutation: CodevalancheStudioActivityGitMutationInput; target: Target } | null>(null)
  /** Null until they were read; a failed read is tried again with the next state of the repository. */
  const [gitSettings, setGitSettings] = useState<{ branchPrefix: string | null; forcePush: boolean } | null>(null)
  const branchPrefix = gitSettings?.branchPrefix ?? null
  const forcePush = gitSettings?.forcePush === true
  const dismissResult = useRef(git.dismissResult)
  dismissResult.current = git.dismissResult
  useEffect(() => {
    if (enabled) return
    setCommitEditor("closed")
    setBranchOpen(false)
    setPendingMutation(null)
    dismissResult.current()
  }, [enabled])
  useEffect(() => {
    if (commitEditor === "restoring-trigger") {
      setCommitEditor("closed")
      if (enabled) commitTrigger.current?.focus({ preventScroll: true })
    }
  }, [commitEditor, enabled])
  useEffect(() => {
    if (!enabled || (!commitOpen && !pendingMutation)) return
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || branchOpen) return
      // A menu or statistics surface owns Escape ahead of this inline child.
      // Ignore only the two markers that this form/confirmation owns itself.
      if (Array.from(document.querySelectorAll("[data-codevalanche-activity-portal]"))
        .some((portal) => portal !== commitForm.current && portal !== confirmation.current)) return
      event.preventDefault()
      event.stopPropagation()
      if (pendingMutation) {
        setPendingMutation(null)
        git.cancelConfirmation()
      } else {
        setCommitEditor("restoring-trigger")
      }
    }
    document.addEventListener("keydown", onEscape, true)
    return () => document.removeEventListener("keydown", onEscape, true)
  }, [branchOpen, commitOpen, enabled, pendingMutation, git.cancelConfirmation])
  const settingsAttempt = gitSettings ? null : state
  useEffect(() => {
    if (!enabled || !workspaceId || !state?.initialized) return
    let cancelled = false
    void requestCodevalancheWorkspace(workspaceId, `/git?view=${gitViews.settings}`, { method: gitReadMethod, cache: "no-store" })
      .then(async response => readEffectiveGitSettings(await response.json().catch(() => null), response.ok))
      .then(effective => {
        if (cancelled || !effective) return
        setGitSettings({ branchPrefix: effective.branchPrefix || null, forcePush: effective.forcePushWithLease === true })
      }).catch(() => {})
    return () => { cancelled = true }
  }, [enabled, workspaceId, state?.initialized, settingsAttempt])
  const busy = git.client.phase === "running" || git.client.phase === "loading"
  const controlsBusy = busy || Boolean(pendingMutation)
  const branchesAvailable = state?.metadataAvailability?.branches !== false && state?.metadataAvailability?.worktrees !== false
  const actions = resolveCodevalancheStudioActivityVisibleGitActions(state, { busy: controlsBusy })
  const createdBranch = state ? resolveCodevalancheStudioActivityBranchCreation(state, branchName, branchPrefix) : null
  const localBranches = state?.branches.filter((branch) => branch.kind === "local") ?? []
  const serverBranches = selectCodevalancheStudioServerOnlyBranches(
    state?.branches.filter((branch) => branch.kind === "remote") ?? [], (branch) => branch.name, localBranches)
  const checkoutBranches = state ? [...localBranches, ...serverBranches].filter((branch) =>
    (!branchName.trim() || branch.name.toLocaleLowerCase().includes(branchName.trim().toLocaleLowerCase()))
    && resolveCodevalancheStudioActivityGitActionGate(state, "checkout_branch", { branchName: branch.name }).allowed) : []

  async function execute(mutation: CodevalancheStudioActivityGitMutationInput, confirmedTarget?: Target) {
    const gate = resolveCodevalancheStudioActivityGitActionGate(state, mutation.action, {
      branchName: "name" in mutation ? mutation.name : undefined, confirmedDefaultBranch: Boolean(confirmedTarget),
    })
    if (!gate.allowed) {
      if (gate.confirmable && target) {
        setPendingMutation({ mutation, target })
        git.requestConfirmation(mutation.action)
      }
      return
    }
    const next = confirmedTarget && supportsDefaultConfirmation(mutation)
      ? { ...mutation, confirmDefaultBranch: true } as CodevalancheStudioActivityGitMutationInput : mutation
    setBranchOpen(false)
    // A background read must never replace the revision the user reviewed.
    const request = { ...next, ...(confirmedTarget ?? target) }
    const ok = await git.mutate(request)
    if (ok && (mutation.action === "commit" || mutation.action === "commit_and_push")) {
      setCommitMessage("")
      setCommitEditor("closed")
    }
    if (ok && mutation.action === "create_branch") setBranchName("")
  }

  if (!enabled) return null
  if (!state && busy) return <SkeletonRegion label={studioT("studio.controls.git.loading")} className="grid gap-1" data-testid="activity-git-skeleton">
    {[0, 1, 2].map((row) => <SkeletonRow key={row} leading="none" lines={1} trailing className="h-8 px-2" />)}
  </SkeletonRegion>
  if (!state) return <ActivityUnavailableRow icon={<GitBranch aria-hidden className="size-[var(--cv-icon)]" />} label={studioT("studio.git.stateUnavailable")} onRetry={() => void git.refresh()} />

  const rowBranch = <CodevalancheStudioActivityRow
    ref={branchTrigger}
    icon={<GitBranch aria-hidden className="size-[var(--cv-icon)]" />}
    label={studioT("studio.remaining.branch")}
    protectLabel
    trailing={<span className="font-mono text-[11.5px] tracking-[-0.01em]">{state.currentBranch || studioT("studio.remaining.detachedHEAD")}{state.upstream && state.upstream.slice(state.upstream.indexOf("/") + 1) !== state.currentBranch ? ` → ${state.upstream}` : ""}</span>}
    chevron={!controlsBusy && branchesAvailable}
    interactive={!controlsBusy && branchesAvailable}
    aria-label={studioT("studio.remaining.gitBranch")}
  />
  const commitRunnable = (action: "commit" | "commit_and_push") => !resolveCodevalancheStudioActivityGitActionAffordance(state, action, { busy: controlsBusy, commitMessage }).disabled
  const commitAndPushGate = resolveCodevalancheStudioActivityGitActionGate(state, "commit_and_push")
  const canOfferCommitAndPush = commitAndPushGate.allowed || commitAndPushGate.confirmable
  const submitCommit = (action: "commit" | "commit_and_push") => {
    if (!commitRunnable(action)) { commitField.current?.focus(); return }
    void execute(action === "commit" ? { action, message: commitMessage } : { action, message: commitMessage, remote: preferredRemote(state.remotes, state.upstream), setUpstream: !state.upstream })
  }
  const commitActionClass = "h-7 min-w-0 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] px-2.5 text-platform-caption font-normal whitespace-nowrap transition-colors ui-hover-surface"

  return <section className="grid min-w-0 grid-cols-[minmax(0,1fr)]" aria-label={studioT("studio.remaining.gitActivity")}>
    {state.metadataAvailability?.worktrees !== false ? <CodevalancheStudioActivityRow icon={<Laptop aria-hidden className="size-[var(--cv-icon)]" />} label={studioT("studio.core.environment")}
      protectLabel
      value={studioT(state.worktreePath ? "studio.remaining.worktree" : "studio.controls.git.local")} /> : null}
    {state.initialized ? <>
      {controlsBusy || !branchesAvailable ? rowBranch : <DropdownMenu open={branchOpen} onOpenChange={(open) => {
        if (open) {
          setBranchWidth(branchTrigger.current?.parentElement?.getBoundingClientRect().width)
          setBranchPlace(placeCodevalancheActivityMenuFrom(branchTrigger.current?.parentElement ?? null, 232))
        }
        setBranchOpen(open)
      }}>
        <DropdownMenuTrigger asChild>{rowBranch}</DropdownMenuTrigger>
        <DropdownMenuContent
          align="start" side={branchPlace.side} sideOffset={branchPlace.sideOffset} collisionPadding={8}
          className="w-[232px] max-w-[calc(100vw-1rem)] max-h-[min(18rem,var(--radix-dropdown-menu-content-available-height))] overflow-y-auto rounded-[var(--cv-radius-panel)] p-1.5"
          style={{ width: branchWidth ? Math.min(232, branchWidth) : 232 }}
          data-codevalanche-activity-portal data-testid="activity-git-branch-picker"
        >
          <DropdownMenuLabel className="px-1.5 py-1 text-[10.5px] font-semibold uppercase tracking-[0.04em] text-[var(--cv-fg-muted)]">{studioT("studio.remaining.branches")}</DropdownMenuLabel>
          <div className="grid gap-1 p-1">
            <Input className="h-7 min-w-0 px-2 text-platform-caption" value={branchName}
              onChange={(event) => setBranchName(event.target.value)}
              onKeyDown={(event) => { if (event.key !== "Escape") event.stopPropagation() }}
              placeholder={studioT("studio.remaining.featureMyBranch")} aria-label={studioT("studio.remaining.newBranchName")} />
            {createdBranch ? <Button variant="native" size="unstyled" type="button"
              className="min-h-7 rounded-[var(--cv-radius-control)] px-2 text-start text-platform-caption ui-hover-surface"
              aria-label={studioT("studio.remaining.createBranch")}
              onClick={() => void execute({ action: "create_branch", name: branchName.trim(), checkout: true })}>
              {studioT("studio.remaining.createBranch")}
              <span className="ms-1 break-all text-[var(--cv-fg-muted)]">{createdBranch}</span>
            </Button> : null}
            {branchPrefix ? <p className="text-platform-caption text-[var(--cv-fg-muted)]" data-testid="activity-git-branch-prefix-hint">{studioT("studio.git.branchPrefixHint", { prefix: branchPrefix })}</p> : null}
            {/* Local changes block every checkout: say why the list is empty instead of leaving it blank. */}
            {state.dirty && checkoutBranches.length === 0 && [...localBranches, ...serverBranches].some((branch) => !branch.current)
              ? <EmptyState variant="inline" className="text-platform-caption text-[var(--cv-fg-muted)]" testId="activity-git-branch-dirty-reason" message={studioT("studio.git.switchBranchNeedsCleanTree")} /> : null}
          </div>
          {checkoutBranches.length > 0 ? <DropdownMenuSeparator /> : null}
          {checkoutBranches.map((branch) => <DropdownMenuItem key={branch.name} className="min-h-[26px] rounded-[var(--cv-radius-control)] py-1 text-platform-caption" onSelect={() => void execute({ action: "checkout_branch", name: branch.name })}>
            <GitBranch aria-hidden className="size-[var(--cv-icon)]" /><span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">{branch.name}</span>
          </DropdownMenuItem>)}
        </DropdownMenuContent>
      </DropdownMenu>}
      {actions.includes("commit") && !commitOpen ? <CodevalancheStudioActivityRow ref={commitTrigger} icon={<GitCommit aria-hidden className="size-[var(--cv-icon)]" />} label={studioT("studio.controls.git.commit")} onClick={() => setCommitEditor("editing")} /> : null}
      {commitOpen && actions.includes("commit") ? <form ref={commitForm} className="mx-1 my-1 grid min-w-0 gap-2 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[color-mix(in_srgb,var(--cv-surface-raised)_70%,transparent)] p-2" data-codevalanche-activity-portal data-testid="activity-git-commit-form" onSubmit={(event) => { event.preventDefault(); submitCommit("commit") }}>
        <Textarea ref={commitField} autoFocus className="field-sizing-fixed min-h-16 w-full resize-y text-platform-caption" value={commitMessage}
          onChange={(event) => setCommitMessage(event.target.value)}
          placeholder={studioT("studio.remaining.commitMessage")} aria-label={studioT("studio.remaining.commitMessage")} />
        <p className="min-h-4 text-platform-caption text-[var(--cv-fg-muted)]">{commitMessage.trim() ? "\u00a0" : studioT("studio.git.enterCommitMessage")}</p>
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <Button variant="native" size="unstyled" className={commitActionClass + " shrink-0 border-[color-mix(in_srgb,var(--cv-fg)_28%,transparent)] bg-[color-mix(in_srgb,var(--cv-fg)_13%,transparent)] font-semibold"} type="submit">{studioT("studio.controls.git.commit")}</Button>
          {canOfferCommitAndPush ? <Button variant="native" size="unstyled" className={commitActionClass + " min-w-0 truncate"} type="button" data-testid="activity-git-commit-and-push" data-force-push={forcePush ? "true" : "false"}
            title={forcePush ? studioT("studio.git.forcePushHint") : undefined}
            onClick={() => submitCommit("commit_and_push")}>
            {forcePush ? studioT("studio.git.commitAndForcePush") : studioT("studio.controls.git.commitAndPush")}
          </Button> : null}
          <Button variant="native" size="unstyled" className={commitActionClass + " shrink-0"} type="button" onClick={() => setCommitEditor("restoring-trigger")}>{studioT("studio.core.cancel")}</Button>
        </div>
      </form> : null}
      {actions.includes("push") ? <CodevalancheStudioActivityRow icon={<UploadCloud aria-hidden className="size-[var(--cv-icon)]" />}
        label={forcePush ? studioT("studio.git.forcePush") : studioT("studio.controls.git.push")}
        value={state.ahead > 0 ? state.ahead : undefined} data-testid="activity-git-push" data-force-push={forcePush ? "true" : "false"}
        title={forcePush ? studioT("studio.git.forcePushHint") : undefined}
        onClick={() => void execute({ action: "push", remote: preferredRemote(state.remotes, state.upstream), setUpstream: !state.upstream })} /> : null}
      {actions.includes("pull") ? <CodevalancheStudioActivityRow icon={<DownloadCloud aria-hidden className="size-[var(--cv-icon)]" />} label={studioT("studio.controls.git.pull")} value={state.behind}
        onClick={() => void execute({ action: "pull", remote: preferredRemote(state.remotes, state.upstream) })} /> : null}
    </> : <CodevalancheStudioActivityRow icon={<GitBranch aria-hidden className="size-[var(--cv-icon)]" />}
      wrapLabel
      label={state.gitMissing ? studioT("studio.git.notInstalled") : state.containingRepositoryRoot ? studioT("studio.git.insideAnotherRepository") : studioT("studio.git.notARepositoryYet")}
      action={!controlsBusy && !state.gitMissing && !state.containingRepositoryRoot && state.canInitialize !== false ? <Button variant="native" size="unstyled" type="button" className="h-[22px] rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[color-mix(in_srgb,var(--cv-fg)_8%,transparent)] px-2 text-[11.5px] font-medium text-[var(--cv-fg)] transition-colors ui-hover-surface [--cv-surface-hover:color-mix(in_srgb,var(--cv-fg)_14%,transparent)]"
        onClick={() => void execute({ action: "init", defaultBranch: "main" })}>{studioT("studio.remaining.initializeGit")}</Button> : undefined} />}
    {!controlsBusy ? <DropdownMenu onOpenChange={(open) => { if (open) setActionsPlace(placeCodevalancheActivityMenuFrom(actionsTrigger.current?.parentElement ?? actionsTrigger.current, 176)) }}>
      <DropdownMenuTrigger asChild><CodevalancheStudioActivityRow ref={actionsTrigger} icon={<MoreHorizontal aria-hidden className="size-[var(--cv-icon)]" />} label={studioT("studio.remaining.gitActions")} interactive /></DropdownMenuTrigger>
      <DropdownMenuContent align="start" side={actionsPlace.side} sideOffset={actionsPlace.sideOffset} collisionPadding={8} className="w-44 max-w-[calc(100vw-1rem)] rounded-[var(--cv-radius-panel)] p-1" data-codevalanche-activity-portal>
        {actions.includes("fetch") ? <DropdownMenuItem className="min-h-[26px] rounded-[var(--cv-radius-control)] py-1 text-platform-caption" data-testid="activity-git-fetch" onSelect={() => void execute({ action: "fetch", remote: preferredRemote(state.remotes, state.upstream) })}><DownloadCloud aria-hidden className="size-[var(--cv-icon)]" />{studioT("studio.git.fetch")}</DropdownMenuItem> : null}
        <DropdownMenuItem className="min-h-[26px] rounded-[var(--cv-radius-control)] py-1 text-platform-caption" onSelect={() => void git.refresh()}><RefreshCw aria-hidden className="size-[var(--cv-icon)]" />{studioT("studio.remaining.refreshGitState")}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu> : busy ? <CodevalancheStudioActivityRow icon={<Spinner />} label={studioT("studio.remaining.working")} /> : null}
    {git.client.errorMessage || git.client.resultMessage ? <Banner tone={git.client.errorMessage ? "danger" : "success"} className="mx-2">
      <span>{git.client.errorMessage || git.client.resultMessage}
      </span>
    </Banner> : null}
    {pendingMutation ? <Card variant="inset" padding="sm" ref={confirmation} data-codevalanche-activity-portal className="mx-2">
      <CodevalancheDefaultBranchQuestion branch={state.defaultBranch ?? ""} />
      <div className="mt-2 flex flex-wrap gap-2">
        <Button variant="ghost" size="sm" type="button" onClick={() => { const { mutation, target } = pendingMutation; setPendingMutation(null); void execute(mutation, target) }}>{studioT("studio.remaining.continue2")}</Button>
        <Button variant="ghost" size="sm" type="button" onClick={() => { setPendingMutation(null); git.cancelConfirmation() }}>{studioT("studio.core.cancel")}</Button>
      </div>
    </Card> : null}
  </section>
}

const INLINE_PILL_BUTTON_CLASS = "h-[22px] rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[color-mix(in_srgb,var(--cv-fg)_8%,transparent)] px-2 text-[11.5px] font-medium text-[var(--cv-fg)] transition-colors ui-hover-surface [--cv-surface-hover:color-mix(in_srgb,var(--cv-fg)_14%,transparent)]"

/** Calm read failures retain one retryable row; red belongs to user actions. */
export function ActivityUnavailableRow(input: { icon: ReactNode; label: string; onRetry: () => void }) {
  return <div className="min-w-0" data-testid="activity-read-unavailable"><CodevalancheStudioActivityRow icon={input.icon} label={input.label} wrapLabel
    action={<Button variant="native" size="unstyled" type="button" className={INLINE_PILL_BUTTON_CLASS} onClick={input.onRetry}>{studioT("studio.remaining.retry")}</Button>} /></div>
}

/**
 * The Pull request module, including its own label.
 *
 * IT DECIDES WHETHER IT APPEARS AT ALL. The overlay used to wrap this in a
 * "Pull request" header unconditionally, so a workspace with no GitHub remote —
 * the common case for a local project — permanently spent a header, a divider
 * and a grey sentence explaining that there was nothing to show. That is exactly
 * the contextual rule being broken: enabled is not a reason to occupy space.
 *
 * The evidence: `capable` is a pull-request read that answered (available, or
 * failed with something the user can retry), `hasContent` is an actual open pull
 * request (or that failure). Loading is neither, so the module stays out of the
 * layout until there is an answer rather than reserving space for one.
 */
export function CodevalancheStudioActivityPullRequestSection({
  workspaceId,
  conversationId,
  enabled = true,
  visible,
  conversationPullRequests,
}: {
  workspaceId: string
  /** The conversation on screen: only its composer takes the Fix prompt. */
  conversationId: string
  enabled?: boolean
  /** The user's switch for the Pull request module. */
  visible: boolean
  /** 22 Oct 2026: the pull requests this conversation opened or named, newest first. */
  conversationPullRequests?: readonly CodevalancheActivityConversationPullRequest[]
}) {
  const shared = useOptionalCodevalancheStudioActivitySnapshot()
  const useNativeRead = !shared || shared.nativePullRequest === true
  const native = useCodevalancheStudioNativeActivityPullRequest(workspaceId, shared?.workspaceKey ?? workspaceId, enabled && visible && useNativeRead)
  const git = useCodevalancheStudioActivityGit({ workspaceId, enabled: enabled && !useNativeRead, readGit: false })
  const model = useNativeRead ? native.model : git.pullRequest
  const phase = useNativeRead ? native.phase : git.pullRequestPhase
  const nextCheckAt = useNativeRead ? native.nextCheckAt : shared?.nextPullRequestCheckAt
  const failed = phase === "failed" || (model?.available === false && Boolean(model.repository))
  const isGitLab = model?.repository?.provider === "gitlab"
  const requestLabel = studioT(isGitLab ? "studio.activity.gitlab.mergeRequest" : "studio.remaining.currentPullRequest")
  const currentNumber = model?.pullRequest?.number ?? null
  const currentRepository = model?.repository ? `${model.repository.owner}/${model.repository.repository}`.toLowerCase() : null
  const others = (conversationPullRequests ?? []).filter((pullRequest) => !(!isGitLab && pullRequest.number === currentNumber
    && `${pullRequest.owner}/${pullRequest.repository}`.toLowerCase() === currentRepository))
  const occupiesCurrent = codevalancheActivityInboxModuleOccupies("pull_request", {
    enabled: visible,
    capable: failed || isGitLab || model?.available === true,
    hasContent: failed || isGitLab || Boolean(model?.pullRequest),
  })
  if (!enabled || !visible || (!occupiesCurrent && others.length === 0)) return null
  return (
    <CodevalancheStudioActivityLabeledSection label={isGitLab && !others.length ? requestLabel : studioT("studio.remaining.pullRequests")}>
      {occupiesCurrent ? <section aria-label={requestLabel}>
        <PullRequestCard
          key={JSON.stringify([workspaceId, conversationId, model?.repository?.provider, model?.repository?.forgeOrigin, currentRepository, currentNumber])}
          workspaceId={workspaceId}
          conversationId={conversationId}
          model={model}
          phase={phase}
          stale={!useNativeRead && git.pullRequestStale}
          lastReadAt={useNativeRead ? null : git.pullRequestReadAt}
          onRefresh={useNativeRead ? native.refresh : () => void git.refreshPullRequest()}
        />
        {nextCheckAt != null && (failed || model?.pullRequest) ? <ActivityPullRequestNextCheck at={nextCheckAt} /> : null}
      </section> : null}
      <CodevalancheStudioActivityPullRequestRows pullRequests={others} onOpen={openCodevalancheStudioExternalUrl} />
    </CodevalancheStudioActivityLabeledSection>
  )
}

function ActivityPullRequestNextCheck({ at }: { at: number }) {
  const label = studioT("studio.git.activityPr.nextCheck")
  const date = new Date(at)
  return <div data-testid="activity-pr-next-check">
    <CodevalancheStudioActivityRow
      icon={<RefreshCw aria-hidden className="size-[var(--cv-icon)]" />}
      label={label}
      value={<time className="whitespace-nowrap" dateTime={date.toISOString()}>{formatCodevalancheStudioClockTime(date)}</time>}
    />
  </div>
}

function PullRequestCard(input: {
  workspaceId: string
  conversationId: string
  model: CodevalancheWorkspaceActivityPullRequestReadModel | null
  phase: "idle" | "loading" | "ready" | "failed"
  stale?: boolean
  lastReadAt?: string | null
  onRefresh: () => void
}) {
  const [fixOutcome, setFixOutcome] = useState<"accepted" | "retry" | null>(null)
  const isGitLab = input.model?.repository?.provider === "gitlab"
  if (input.phase === "idle" || (input.phase === "loading" && !input.model)) {
    return <SkeletonRegion label={studioT("studio.remaining.loadingCurrentPullRequest")}><SkeletonRow leading="none" lines={1} trailing className="h-8 px-2" /></SkeletonRegion>
  }
  if (input.phase === "failed" || (isGitLab && !input.model?.available)) {
    return <ActivityUnavailableRow icon={<GitPullRequest aria-hidden className="size-[var(--cv-icon)]" />} label={studioT(isGitLab ? "studio.activity.gitlab.unavailable" : "studio.remaining.pullRequestStateIsUnavailable")} onRetry={input.onRefresh} />
  }
  if (!input.model?.available) {
    return <ActivityUnavailableRow icon={<GitPullRequest aria-hidden className="size-[var(--cv-icon)]" />} label={formatPullRequestUnavailableReason(input.model?.reason)} onRetry={input.onRefresh} />
  }
  const pullRequest = input.model.pullRequest
  if (!pullRequest) {
    return <CodevalancheStudioActivityRow icon={<GitPullRequest aria-hidden className="size-[var(--cv-icon)]" />}
      label={studioT(isGitLab ? "studio.activity.gitlab.noOpenRequest" : "studio.remaining.noOpenPullRequestForThisBranch")}
      action={isGitLab ? <Button variant="native" size="unstyled" type="button" className="cv-text-target text-platform-caption underline" onClick={input.onRefresh}>{studioT("studio.core.refresh")}</Button> : undefined} />
  }
  const failedChecks = pullRequest.checks.filter(didActivityCheckFail).map((check) => ({ name: check.name, detailsUrl: check.url }))
  const canFix = !isGitLab && (pullRequest.conflictState === "conflicting" || failedChecks.length > 0 || pullRequest.comments.length > 0)
  const reviewers = pullRequest.requestedReviewers?.join(", ")

  function requestFix() {
    const prompt = buildCodevalancheStudioActivityPullRequestFixPrompt({
      number: pullRequest!.number,
      title: pullRequest!.title,
      headBranch: pullRequest!.headBranch,
      baseBranch: pullRequest!.baseBranch,
      conflictState: pullRequest!.conflictState,
      failedChecks,
      reviewComments: pullRequest!.comments.map((comment) => ({ path: comment.path, line: comment.line, body: comment.body })),
      reviewCommentsIncomplete: pullRequest!.reviewCommentsIncomplete === true,
    })
    const detail = {
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      pullRequestNumber: pullRequest!.number,
      prompt,
      outcome: undefined as "accepted" | "draft_not_empty" | undefined,
    }
    window.dispatchEvent(new CustomEvent(CODEVALANCHE_STUDIO_ACTIVITY_FIX_PULL_REQUEST_EVENT, { detail }))
    setFixOutcome(detail.outcome === "accepted" ? "accepted" : "retry")
  }

  return <div className="grid min-w-0 grid-cols-[minmax(0,1fr)]">
    {input.stale ? <div role="status" data-testid="activity-pr-read-stale"><CodevalancheStudioActivityRow
      icon={<RefreshCw aria-hidden className="size-[var(--cv-icon)]" />} label={studioT("studio.activity.read.stale")}
      wrapLabel
      title={[studioT("studio.activity.read.stale"), input.lastReadAt ? formatCodevalancheStudioDateTime(input.lastReadAt) : null].filter(Boolean).join(" · ")}
      action={<Button variant="native" size="unstyled" type="button" className={INLINE_PILL_BUTTON_CLASS} onClick={input.onRefresh}>{studioT("studio.remaining.retry")}</Button>}
    /></div> : null}
    <CodevalancheStudioActivityRow data-testid="activity-current-pull-request"
      icon={pullRequest.draft ? <GitPullRequestDraft aria-hidden className="size-[var(--cv-icon)]" /> : <GitPullRequest aria-hidden className="size-[var(--cv-icon)] text-[var(--cv-success)]" />}
      external={Boolean(pullRequest.url)} label={pullRequest.title}
      trailing={<span className="rounded-[var(--cv-radius-control)] bg-[color-mix(in_srgb,var(--cv-fg-muted)_12%,transparent)] px-1 font-mono text-[11px] text-[var(--cv-fg-secondary)]">{`${isGitLab ? "!" : "#"}${pullRequest.number}`}</span>}
      title={pullRequest.url ? `${pullRequest.title} · ${studioT(isGitLab ? "studio.activity.gitlab.open" : "studio.activity.openOnGitHub")}` : pullRequest.title}
      onClick={pullRequest.url ? () => openCodevalancheStudioExternalUrl(pullRequest.url) : undefined}
      value={input.phase === "loading" ? <Spinner size="sm" /> : undefined} />
    {isGitLab ? <CodevalancheStudioActivityRow icon={<RefreshCw aria-hidden className="size-[var(--cv-icon)]" />}
      label={studioT("studio.activity.gitlab.source")} value={input.model.repository?.forgeOrigin}
      title={input.model.repository?.forgeOrigin}
      action={<Button variant="native" size="unstyled" type="button" className={INLINE_PILL_BUTTON_CLASS} onClick={input.onRefresh}>{studioT("studio.core.refresh")}</Button>} /> : null}
    <CodevalancheStudioActivityRow icon={<GitBranch aria-hidden className="size-[var(--cv-icon)]" />} label={<span className="font-mono text-[11.5px]">{pullRequest.headBranch + " → " + pullRequest.baseBranch}</span>}
      title={pullRequest.headBranch + " → " + pullRequest.baseBranch}
      value={pullRequest.author + (pullRequest.draft ? " · " + studioT("studio.controls.git.draft") : "")} />
    {pullRequest.conflictState === "conflicting" ? <CodevalancheStudioActivityRow icon={<Warning aria-hidden className="size-[var(--cv-icon)]" />} label={studioT("studio.remaining.mergeConflictsNeedAttention")} tone="warning" wrapLabel /> : null}
    {pullRequest.mergeBlocked && pullRequest.conflictState !== "conflicting" ? <CodevalancheStudioActivityRow
      icon={<Warning aria-hidden className="size-[var(--cv-icon)]" />}
      label={studioT("studio.git.activityPr.mergeBlocked")} tone="warning" wrapLabel /> : null}
    {reviewers ? <CodevalancheStudioActivityRow icon={<MessageSquare aria-hidden className="size-[var(--cv-icon)]" />}
      label={studioT("studio.git.activityPr.reviewRequested")} value={<bdi className="min-w-0 truncate">{reviewers}</bdi>}
      title={`${studioT("studio.git.activityPr.reviewRequested")} · ${reviewers}`} /> : null}
    <p className="px-2 pt-1.5 pb-0.5 text-[11px] font-medium text-[var(--cv-fg-muted)]">{studioT("studio.remaining.checks")}</p>
    {pullRequest.checks.length ? pullRequest.checks.map((check) => {
      const app = !isGitLab && (check.status !== "completed" || didActivityCheckFail(check)) ? check.appName : null
      const label = isGitLab
        ? studioT(check.source === "merge_request_event" ? "studio.activity.gitlab.mergeRequestPipeline" : "studio.activity.gitlab.pipeline")
        : check.name
      return <CodevalancheStudioActivityRow key={check.name + ":" + (check.url || "")}
        icon={<Check aria-hidden className="size-[var(--cv-icon)]" />} label={label}
        title={isGitLab ? pullRequest.headSha : app ? `${label} · ${app}` : label}
        value={<>
          {app ? <bdi className="min-w-0 truncate">{app}</bdi> : null}
          <span className={checkTone(check.status, check.conclusion)}><span aria-hidden className="size-1.5 rounded-full bg-current" />{describeCheckState(check.status, check.conclusion)}</span>
        </>} />
    })
      : <CodevalancheStudioActivityRow icon={<Check aria-hidden className="size-[var(--cv-icon)]" />} label={studioT("studio.remaining.noChecksReported")} />}
    {pullRequest.comments.length ? <>
      <p className="px-2 pt-1.5 pb-0.5 text-[11px] font-medium text-[var(--cv-fg-muted)]">{studioT("studio.remaining.comments")}{pullRequest.commentCount + pullRequest.reviewCommentCount}{studioT("studio.remaining.copy")}</p>
      {pullRequest.comments.slice(0, 6).map((comment) => <CodevalancheStudioActivityRow key={comment.kind + ":" + comment.id}
        icon={<MessageSquare aria-hidden className="size-[var(--cv-icon)]" />} label={comment.body || studioT("studio.remaining.commentWithoutText")} wrapLabel value={comment.author}
        title={comment.author + (comment.path ? " · " + comment.path + (comment.line ? ":" + comment.line : "") : "") + "\n" + comment.body} />)}
    </> : null}
    {canFix ? <CodevalancheStudioActivityRow icon={<Wrench aria-hidden className="size-[var(--cv-icon)]" />}
      label={studioT(fixOutcome === "accepted" ? "studio.remaining.fixRequested" : fixOutcome === "retry" ? "studio.remaining.retry" : "studio.controls.git.fix")}
      tone="accent" onClick={requestFix} /> : null}
  </div>
}

/**
 * #194 (13 Oct 2026): a check's state in words. The row printed GitHub's own
 * codes ("success", "in_progress") in every language. A code GitHub adds later
 * still prints as sent rather than as a guess.
 */
const CHECK_STATE_KEYS: Readonly<Record<string, CodevalancheStudioLocaleKey>> = {
  success: "studio.git.check.passed",
  failure: "studio.git.check.failed",
  startup_failure: "studio.git.check.failed",
  neutral: "studio.git.check.neutral",
  cancelled: "studio.git.check.cancelled",
  skipped: "studio.git.check.skipped",
  timed_out: "studio.git.check.timedOut",
  action_required: "studio.git.check.actionRequired",
  stale: "studio.git.check.stale",
  queued: "studio.git.check.queued",
  requested: "studio.git.check.queued",
  waiting: "studio.git.check.queued",
  pending: "studio.git.check.queued",
  in_progress: "studio.git.check.running",
  completed: "studio.git.check.completed",
}

function describeCheckState(status: string, conclusion: string | null) {
  const code = conclusion || status
  const key = Object.hasOwn(CHECK_STATE_KEYS, code) ? CHECK_STATE_KEYS[code] : undefined
  return key ? studioT(key) : code
}

function preferredRemote(remotes: string[], upstream: string | null) {
  const tracked = upstream?.split("/", 1)[0]
  if (tracked && remotes.includes(tracked)) return tracked
  return remotes.includes("origin") ? "origin" : remotes[0]
}

function supportsDefaultConfirmation(mutation: CodevalancheStudioActivityGitMutationInput): mutation is Extract<CodevalancheStudioActivityGitMutationInput, { action: "commit" | "commit_and_push" | "pull" | "push" }> {
  return ["commit", "commit_and_push", "pull", "push"].includes(mutation.action)
}

function formatPullRequestUnavailableReason(reason: string | null | undefined) {
  if (reason === "github_remote_not_found") return studioT("studio.git.pr.addRemote")
  if (reason === "repository_not_initialized") return studioT("studio.git.pr.initGit")
  if (reason === "detached_head") return studioT("studio.git.pr.checkoutBranch")
  if (reason === "github_api_401") return studioT("studio.git.pr.authRequired")
  if (reason === "github_api_403") return studioT("studio.git.activityPr.accessRefused")
  if (reason === "github_api_429") return studioT("studio.git.activityPr.rateLimited")
  return studioT("studio.git.pr.unavailable")
}

function didActivityCheckFail(check: CodevalancheWorkspaceActivityPullRequestCheck) {
  return check.status === "completed" && !!check.conclusion
    && !["success", "neutral", "skipped"].includes(check.conclusion)
}

function checkTone(status: string, conclusion: string | null) {
  const base = "inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px] font-medium whitespace-nowrap "
  if (status !== "completed") return base + "bg-[color-mix(in_srgb,var(--cv-warning)_14%,transparent)] text-[var(--cv-warning)]"
  if (conclusion === "success" || conclusion === "neutral" || conclusion === "skipped") return base + "bg-[color-mix(in_srgb,var(--cv-success)_13%,transparent)] text-[var(--cv-success)]"
  return base + "bg-[color-mix(in_srgb,var(--cv-danger)_14%,transparent)] text-[var(--cv-danger)]"
}
