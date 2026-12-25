"use client"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { useState, useSyncExternalStore } from "react"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { manualCheckoutNotice, manualCheckoutRecovery } from "@/lib/localization/codevalancheStudioManualCheckoutCopy"
import { useStudioWorkspaceBranches } from "./codevalancheStudioSidebarCardData"
import { readStudioEngineRunningWork, readStudioEngineWorkspaceOverviews, readStudioEngineProjectOverviewVersion, subscribeStudioEngineProjectOverviews } from "./codevalancheStudioEngineState.ts"
import { subscribeCodevalancheRunningWorkAnswers } from "./useCodevalancheRunningWork"
import { useCodevalancheStudioTaskOrder } from "./codevalancheStudioTaskOrder"
import { isCodevalancheAppOwnFolder } from "./codevalancheStudioAppOwnFolder.ts"
import { codevalancheProjectNameFromPath } from "./codevalancheStudioProjectPickerModel"
import { Check, GitBranch, Laptop, Plus } from "@/components/ui/icons"
import { Banner } from "@/components/ui/banner"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import type { CodevalancheComposerEnvironmentSelection } from "@/lib/codevalanche/workspace/workspaceExecutionContext"
import {
  buildCodevalancheEnvironmentOptions,
  canCreateWorktree,
  isSameCheckout,
  resolveEnvironmentShortLabel,
  resolveLinkedWorktrees,
  checkoutWorkers,
  resolveNewWorktreeBranchName,
  shouldShowEnvironmentPicker,
  type CodevalancheEnvironmentOption,
} from "./codevalancheStudioEnvironmentPickerModel"

const ENVIRONMENT_ICON_CLASS = "size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]"
const ENVIRONMENT_SELECTED_ICON_CLASS = "size-[var(--cv-icon)] shrink-0 text-[var(--codevalanche-teal)]"

type PickerProps = {
  showComputer?: boolean
  workspaceId: string | null
  workspaceRootDir: string | null
  isGitRepository: boolean
  /** Legacy caller compatibility; selections now use onSelectEnvironment. */
  onSelectCheckout: (checkoutPath: string) => void | Promise<void>
  environmentSelection?: CodevalancheComposerEnvironmentSelection | null
  onSelectEnvironment?: (selection: CodevalancheComposerEnvironmentSelection | null) => void
}

export function ManualCheckoutRecovery({ selection, root, onConfirm }: {
  selection: CodevalancheComposerEnvironmentSelection
  root?: string | null
  onConfirm: () => void
}) {
  const { translator } = useCodevalancheStudioLocalization()
  const copy = manualCheckoutRecovery(translator.locale)
  return <Banner tone="warning" className="mx-3 mb-2" data-testid="manual-checkout-recovery"
    action={root ? <Button type="button" size="sm" variant="outline" onClick={onConfirm}>{copy.action}</Button> : undefined}>
    {copy.message}
    <div className="break-all">
      {selection.kind === "new-worktree" ? <>{studioT("studio.environment.newWorktree")} · </> : null}
      <bdi dir="ltr">{selection.kind === "existing-worktree" ? selection.path : selection.branch}</bdi>
    </div>
    {root ? <div className="break-all">{studioT("studio.environment.localProject")} · <bdi dir="ltr">{root}</bdi></div>
      : studioT("studio.projectTabs.folderMissing")}
  </Banner>
}

/** A different project closes the old menu synchronously, including any pending selection. */
export function CodevalancheStudioComposerEnvironmentPicker(input: PickerProps) {
  return <CheckoutPicker key={JSON.stringify([input.workspaceId, input.workspaceRootDir])} {...input} />
}

function CheckoutPicker(input: PickerProps) {
  const [open, setOpen] = useState(false)
  const { translator } = useCodevalancheStudioLocalization()
  const workspaceId = input.workspaceId ?? ""
  const root = input.workspaceRootDir ?? ""
  // A task outside any project works in the app's own folder: its branch is nobody's choice.
  const ownFolder = isCodevalancheAppOwnFolder(root)
  const { answer: readModel, entry } = useStudioWorkspaceBranches(workspaceId, root, !!workspaceId && !!root && input.isGitRepository && !ownFolder)
  const options = buildCodevalancheEnvironmentOptions({
    readModel, projectRoot: root,
    currentCheckoutPath: input.environmentSelection?.kind === "existing-worktree" ? input.environmentSelection.path : input.environmentSelection?.kind === "new-worktree" ? null : input.workspaceRootDir,
  })
  const currentOption = options.find((option) => option.isCurrent)
  const currentBranch = currentOption ? currentOption.branch : readModel?.current ?? null
  const newBranch = input.environmentSelection?.kind === "new-worktree" ? input.environmentSelection.branch
    : resolveNewWorktreeBranchName({ base: currentBranch, readModel })
  const source = readModel?.worktrees.find(tree => isSameCheckout(tree.path, currentOption?.path ?? root))
  const canCreate = canCreateWorktree(source)

  const canChooseCheckout = !ownFolder && shouldShowEnvironmentPicker({
    hasProject: Boolean(input.workspaceId),
    isGitRepository: input.isGitRepository,
    linkedWorktreeCount: readModel ? resolveLinkedWorktrees(readModel).length : 0,
    canCreateWorktree: canCreate,
  })
  const selected = input.environmentSelection
  // A restored choice must stay visible (and reversible) while Git is unavailable.
  if (!canChooseCheckout && !(selected && workspaceId && root && input.onSelectEnvironment)) {
    return input.showComputer ? (
      <span className="inline-flex h-[var(--cv-control-md)] shrink-0 items-center gap-2 px-2 text-platform-label font-medium text-[var(--cv-fg-secondary)]">
        <Laptop className={ENVIRONMENT_ICON_CLASS} aria-hidden="true" />
        {studioT("studio.newTask.thisComputer")}
      </span>
    ) : null
  }

  const shortLabel = selected?.kind === "new-worktree" ? selected.branch
    : currentOption?.branch ?? (selected?.kind === "existing-worktree" ? codevalancheProjectNameFromPath(selected.path)
      : resolveEnvironmentShortLabel({ options, isPending: false, selection: selected }))
  const TriggerIcon = input.environmentSelection || currentOption?.kind === "worktree" ? GitBranch : Laptop

  function handleCreateWorktree() {
    if (!workspaceId) return
    if (selected?.kind !== "new-worktree") input.onSelectEnvironment?.({ kind: "new-worktree", branch: newBranch, startPoint: currentBranch ?? source?.headOid ?? "HEAD" })
    setOpen(false)
  }

  function handleSelect(option: CodevalancheEnvironmentOption) {
    if (option.isCurrent) return
    input.onSelectEnvironment?.(option.kind === "local" ? null : { kind: "existing-worktree", path: option.path })
    setOpen(false)
  }

  return (
    <DropdownMenu open={open} onOpenChange={next => {
      if (next) void entry?.read() // Shared TTL and in-flight read, also used by the sidebar.
      setOpen(next)
    }}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          aria-label={studioT("studio.environment.runEnvironment", { label: shortLabel })}
          title={[shortLabel, currentOption?.path ?? (selected?.kind === "existing-worktree" ? selected.path : null)].filter(Boolean).join(" · ")}
          data-testid="codevalanche-composer-environment-picker"
          className="inline-flex h-[var(--cv-control-md)] max-w-[var(--cv-size-composer-environment-picker-max-w)] shrink-0 items-center gap-2 rounded-cv-control px-2 text-platform-label font-medium text-[var(--cv-fg-secondary)] transition-colors ui-hover-surface data-[state=open]:bg-[var(--cv-surface-hover)] disabled:opacity-60"
        >
          <TriggerIcon className="size-[var(--cv-icon)] shrink-0" aria-hidden="true" />
          <span className="min-w-0 truncate">{shortLabel}</span>
        </Button>
      </DropdownMenuTrigger>
      {/* Upward, for the same reason the project picker is: this bar sits on top
          of the composer, and below it there is never room. */}
      <DropdownMenuContent presentation="compact"
        side="top"
        align="start"
        sideOffset={6}
        collisionPadding={12}
        className="max-h-[min(340px,var(--radix-dropdown-menu-content-available-height))] w-[min(320px,calc(100vw-48px))]"
      >
        <DropdownMenuLabel>{input.onSelectEnvironment ? studioT("studio.environment.continueIn")
          : studioT("studio.count.worktrees", { count: options.length })}</DropdownMenuLabel>
        {input.onSelectEnvironment && selected && !options.some(option => option.kind === "local") ? (
          <DropdownMenuItem role="menuitemradio" aria-checked={false} title={root} onSelect={() => input.onSelectEnvironment?.(null)}>
            <Laptop className={ENVIRONMENT_ICON_CLASS} />
            <span className="truncate">{studioT("studio.environment.localProject")} · {codevalancheProjectNameFromPath(root)}</span>
          </DropdownMenuItem>
        ) : null}
        <CheckoutRows workspaceId={workspaceId} root={root} options={options} onChoose={input.onSelectEnvironment ? handleSelect : undefined} />
        {input.onSelectEnvironment && canCreate ? (
          <DropdownMenuItem
            role="menuitemradio"
            aria-checked={input.environmentSelection?.kind === "new-worktree"}
            onSelect={(event) => {
              event.preventDefault()
              handleCreateWorktree()
            }}
          >
            <Plus className={ENVIRONMENT_ICON_CLASS} />
            <span className="min-w-0 flex-1">
              <span className="block truncate">{studioT("studio.environment.newWorktree")}</span>
              <bdi dir="ltr" className="block truncate text-platform-caption text-[var(--cv-fg-secondary)]">{newBranch}</bdi>
            </span>
            {input.environmentSelection?.kind === "new-worktree" ? <Check className={ENVIRONMENT_SELECTED_ICON_CLASS} /> : null}
          </DropdownMenuItem>
        ) : null}

        {input.onSelectEnvironment ? (
          <p className="px-2 py-1 text-platform-caption text-[var(--cv-fg-secondary)]">{manualCheckoutNotice(translator.locale)}</p>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Observe existing publications only while the choices are on screen. */
function CheckoutRows({ workspaceId, root, options, onChoose }: {
  workspaceId: string; root: string; options: readonly CodevalancheEnvironmentOption[]; onChoose?: (option: CodevalancheEnvironmentOption) => void
}) {
  useSyncExternalStore(subscribeStudioEngineProjectOverviews, readStudioEngineProjectOverviewVersion, () => 0)
  const running = useSyncExternalStore(subscribeCodevalancheRunningWorkAnswers, readStudioEngineRunningWork, readStudioEngineRunningWork)
  const workers = checkoutWorkers({
    workspaceId, root, tasks: readStudioEngineWorkspaceOverviews(workspaceId).flatMap(view => view.tasks ?? []),
    runs: running.error ? [] : running.items, titles: useCodevalancheStudioTaskOrder(workspaceId) ?? [],
  })
  return <>{options.map(option => {
    const names = workers(option.path).join(", ")
    const branch = option.branch ?? studioT("studio.environment.detachedWorktree")
    const label = option.kind === "local" ? `${option.label} · ${branch}` : branch
    const title = [option.path, names].filter(Boolean).join(" · ")
    const content = <>
      {option.kind === "local" ? <Laptop className={ENVIRONMENT_ICON_CLASS} /> : <GitBranch className={ENVIRONMENT_ICON_CLASS} />}
      <span className="min-w-0 flex-1">
        <bdi className="block truncate">{label}</bdi>
        <bdi dir="ltr" className="block truncate text-platform-caption text-[var(--cv-fg-secondary)]">{codevalancheProjectNameFromPath(option.path)}</bdi>
        {names ? <span className="block truncate text-platform-caption">{studioT("studio.liveStatus.working")} · <bdi>{names}</bdi></span> : null}
      </span>
      {option.isCurrent ? <Check className={ENVIRONMENT_SELECTED_ICON_CLASS} /> : null}
    </>
    return onChoose
      ? <DropdownMenuItem key={option.path} role="menuitemradio" aria-checked={option.isCurrent}
          title={title} onSelect={() => onChoose(option)}>{content}</DropdownMenuItem>
      : <div key={option.path} title={title} className="flex items-center gap-2 px-2 py-1 text-platform-label">{content}</div>
  })}</>
}
