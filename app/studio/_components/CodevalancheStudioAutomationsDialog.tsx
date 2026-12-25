"use client"
import { codevalancheRouteFetch } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { getStateNotificationClient } from "@/lib/desktop/notifications/stateNotificationClient"

import { LoadingState, ErrorState } from "@/components/ui/screen-states"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { hasCodevalancheDesktopAutomationPermission } from "@/lib/desktop/automations/index.ts"
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject, type Dispatch, type SetStateAction } from "react"
import {restoreCodevalancheDialogFocus} from "./useCodevalancheStudioPanelFocusReturn"
import { CalendarClock, FolderOpen, Plus } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { Banner } from "@/components/ui/banner"
import { Card } from "@/components/ui/card"
import { BlankSlate } from "@/components/ui/blank-slate"
import { CodevalancheAutomationListSkeleton } from "@/app/_components/CodevalancheLoadingSkeletons"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { fetchCodevalancheDesktopModels } from "@/lib/desktop/codevalancheDesktopModelPickerClient"
import type { CodevalancheChatModelOption } from "@/app/studio/_components/CodevalancheStudioModelPicker"
import { listCodevalancheStudioModelHarnessChoices } from "@/app/studio/_components/codevalancheStudioModelPickerCatalog"
import { mergeCodevalancheStudioStoredOnlyModels } from "@/app/studio/_components/codevalancheStudioChatModelsResponse"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import type { CodevalancheDesktopAutomationOccurrenceEntry, CodevalancheDesktopAutomationRun } from "@/lib/desktop/codevalancheDesktopAutomationTypes.ts"
import {
  buildAutomationCooldownFromForm,
  buildAutomationFormFromItem,
  buildAutomationRetryPolicyFromForm,
  buildAutomationTimingPatchFromForm,
  buildAutomationTriggerFromForm,
  CodevalancheStudioAutomationForm,
  EMPTY_AUTOMATION_FORM,
  type AutomationFormState,
} from "./codevalancheStudioAutomationForm"
import { resolveAutomationFormReasoningEffort } from "./codevalancheStudioAutomationFormReadiness"
import { CodevalancheStudioAutomationList } from "./codevalancheStudioAutomationList"
import { CodevalancheStudioAutomationError } from "./codevalancheStudioAutomationError"
import { CODEVALANCHE_STUDIO_OPEN_SETUP_GUIDE_EVENT } from "./codevalancheStudioNavigationEvents"
import {
  cancelCodevalancheStudioAutomationRun,
  createCodevalancheStudioAutomation,
  codevalancheStudioAutomationCopy,
  deleteCodevalancheStudioAutomation,
  describeCodevalancheStudioAutomationRunNowError,
  describeCodevalancheStudioAutomationSaveError,
  describeCodevalancheStudioAutomationError,
  describeCodevalancheStudioAutomationSchedulerHealth,
  fetchCodevalancheStudioAutomationRuns,
  fetchCodevalancheStudioAutomations,
  observeCodevalancheStudioAutomationList,
  retryCodevalancheStudioAutomationRun,
  runCodevalancheStudioAutomationNow,
  updateCodevalancheStudioAutomation,
  type CodevalancheStudioAutomationListItem,
  type CodevalancheStudioAutomationRead,
  type CodevalancheStudioAutomationSchedulerHealth,
} from "./codevalancheStudioAutomationsData"
import { buildCodevalancheStudioAutomationScopes } from "./codevalancheStudioAutomationScope"
import { BoardEmpty, BoardFrame, BoardNew, BoardSearch } from "./CodevalancheStudioHomeBoards"

const LIST_REFRESH_IDLE_MS = 12_000
const LIST_REFRESH_RUNNING_MS = 5_000
/** Runs and skipped/deferred occurrences shown when a card's history is open. */
const EXPANDED_HISTORY_LIMIT = 20

type CodevalancheStudioAutomationsDialogProps = {
  returnFocusRef?:RefObject<HTMLElement|null>
  composerHostRef?:RefObject<HTMLElement|null>
  open: boolean
  onOpenChange: (open: boolean) => void
  workspaces: CodevalancheWorkspaceSummary[]
  selectedWorkspaceId: string
  onOpenConversation?: (input: { workspaceId: string; conversationId: string }) => void
  /** The Studio's folder picker, offered when no project has a folder to run automations in. */
  onOpenFolder?: () => void
  setError?: (message: string | null) => void
  /** Drawn as a page over the main area instead of a dialog (the new bar's Home). */
  board?: boolean
}

export function CodevalancheStudioAutomationsBoard(input: Omit<CodevalancheStudioAutomationsDialogProps, "open" | "onOpenChange" | "board"> & { onClose: () => void }) {
  return <AutomationsDialogBody {...input} open board onOpenChange={(open) => { if (!open) input.onClose() }} />
}

export function CodevalancheStudioAutomationsDialog(input: CodevalancheStudioAutomationsDialogProps) {
  return <Dialog open={input.open} onOpenChange={input.onOpenChange}>
    <DialogContent closeLabel={studioT("studio.core.close")} className="min-w-0 max-h-[86vh] overflow-x-hidden overflow-y-auto sm:max-w-3xl"
      onCloseAutoFocus={event=>{if(input.returnFocusRef){event.preventDefault();restoreCodevalancheDialogFocus(input.returnFocusRef.current,input.composerHostRef?.current??null)}}}>
      <AutomationsDialogBody {...input} />
    </DialogContent>
  </Dialog>
}

function AutomationsDialogBody({
  open,
  onOpenChange,
  workspaces,
  selectedWorkspaceId,
  onOpenConversation,
  onOpenFolder,
  board,
}: CodevalancheStudioAutomationsDialogProps) {
  // One "Tasks" entry and the projects by name, never the storage names of
  // individual tasks (Q37). See codevalancheStudioAutomationScope.ts.
  const scopes = useMemo(
    () => buildCodevalancheStudioAutomationScopes({ workspaces, selectedWorkspaceId }),
    [workspaces, selectedWorkspaceId],
  )
  const [projectWorkspaceId, setProjectWorkspaceId] = useState<string | null>(null)
  useEffect(()=>{if(!open)setProjectWorkspaceId(null)},[open])
  const activeScope = scopes.options.find((option) => option.workspaceId === projectWorkspaceId)
    ?? scopes.options.find((option) => option.workspaceId === scopes.defaultWorkspaceId)
    ?? null
  const activeWorkspace = activeScope
    ? workspaces.find((workspace) => workspace.id === activeScope.workspaceId) ?? null
    : null
  const workspaceRoot = activeScope?.rootDir || null
  // The project itself, beside its folder (ui-1141): several projects may share
  // one folder and each has its own automations, so every request names it and
  // switching between two such projects reads the other one's list.
  const workspaceId = activeScope?.workspaceId || null
  const listScope = workspaceRoot ? `${workspaceId ?? ""}\u0000${workspaceRoot}` : null

  const [items, setItems] = useState<CodevalancheStudioAutomationListItem[]>([])
  const [health, setHealth] = useState<CodevalancheStudioAutomationSchedulerHealth | null>(null)
  const [listRead, setListRead] = useState<CodevalancheStudioAutomationRead>({ phase: "ready" })
  const listError = listRead.phase === "failed" ? listRead.error : null
  const [actionError, setActionError] = useState<string | null>(null)
  const [actionErrorDetail, setActionErrorDetail] = useState<string | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const [form, setForm] = useState<AutomationFormState | null>(null)
  const [isSaving, setIsSaving] = useState(false)
  const [models, setModels] = useState<CodevalancheChatModelOption[]>([])
  const [modelsRead, setModelsRead] = useState<"loading" | "failed" | "ready">("loading")
  const [modelsRetry, setModelsRetry] = useState(0)

  const [expandedRunsFor, setExpandedRunsFor] = useState<string | null>(null)
  const [expandedRuns, setExpandedRuns] = useState<CodevalancheDesktopAutomationRun[]>([])
  const [expandedOccurrences, setExpandedOccurrences] = useState<CodevalancheDesktopAutomationOccurrenceEntry[]>([])
  const [historyRead, setHistoryRead] = useState<CodevalancheStudioAutomationRead>({ phase: "loading" })
  const [historyAttempt, setHistoryAttempt] = useState(0)
  const [pendingRunId, setPendingRunId] = useState<string | null>(null)
  const [pendingCancelId, setPendingCancelId] = useState<string | null>(null)
  const [pendingRetryRunId, setPendingRetryRunId] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<CodevalancheStudioAutomationListItem | null>(null)
  const [isDeleting, setIsDeleting] = useState(false)
  const [search, setSearch] = useState("")

  // One request per refresh: the list answers with the scheduler's heartbeat
  // beside it (Q39).
  const listScopeRef = useRef(listScope)
  const listProjectRef = useRef(workspaceId)
  const listReadSeq = useRef(0)
  const listRefreshMs = useRef(LIST_REFRESH_IDLE_MS)
  listScopeRef.current = listScope
  listProjectRef.current = workspaceId
  const setListError = useCallback((error: string | null) => {
    setListRead(error === null ? { phase: "ready" } : { phase: "failed", error })
  }, [])
  const refreshList = useCallback(async (root: string, signal?: AbortSignal) => {
    const seq = ++listReadSeq.current
    const project = listProjectRef.current
    const scope = `${project ?? ""}\u0000${root}`
    const list = await fetchCodevalancheStudioAutomations({ workspaceRoot: root, workspaceId: project, ...(signal ? { signal } : {}) })
    if (signal?.aborted || scope !== listScopeRef.current || seq !== listReadSeq.current) return
    getStateNotificationClient().reportRead('automation-health', list.ok)
    setNowMs(Date.now())
    if (!list.ok) {
      setListError(list.error ?? "")
    } else {
      listRefreshMs.current = list.items.some(item => item.running) ? LIST_REFRESH_RUNNING_MS : LIST_REFRESH_IDLE_MS
      setListError(null)
      setItems(list.items)
      setHealth(list.health ?? null)
    }
  }, [setListError])

  useEffect(() => {
    listRefreshMs.current = LIST_REFRESH_IDLE_MS
    setItems([])
    setListRead({ phase: "ready" })
  }, [listScope])
  useEffect(() => {
    if (!open || !workspaceRoot) return
    setListRead({ phase: "loading" })
    return observeCodevalancheStudioAutomationList(
      signal => refreshList(workspaceRoot, signal),
      () => listRefreshMs.current,
    )
  }, [open, workspaceRoot, listScope, refreshList])

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    setModelsRead("loading")
    void fetchCodevalancheDesktopModels(codevalancheRouteFetch, { signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return
      // Only an answer can say that no AI is connected; a failed read keeps the last list.
      if (result.error !== null) {
        setModelsRead("failed")
        return
      }
      // Stored-only rows resolve a saved automation; the form never offers them.
      setModels(mergeCodevalancheStudioStoredOnlyModels(result.response))
      setModelsRead("ready")
    })
    return () => controller.abort()
  }, [open, modelsRetry])

  useEffect(() => {
    if (!open) {
      setForm(null)
      setActionError(null)
      setActionErrorDetail(null)
      setExpandedRunsFor(null)
      setDeleteTarget(null)
    }
  }, [open])

  useEffect(() => {
    if (!open || !workspaceRoot || !expandedRunsFor) return
    let cancelled = false
    void fetchCodevalancheStudioAutomationRuns({
      workspaceRoot,
      workspaceId,
      automationId: expandedRunsFor,
      limit: EXPANDED_HISTORY_LIMIT,
    }).then((result) => {
      if (cancelled) return
      // A failed read keeps the entries of the last one that answered.
      if (!result.ok) return setHistoryRead({ phase: "failed", error: result.error ?? "" })
      setHistoryRead({ phase: "ready" })
      setExpandedRuns(result.runs)
      setExpandedOccurrences(result.occurrences)
    })
    return () => {
      cancelled = true
    }
  }, [open, workspaceRoot, workspaceId, expandedRunsFor, items, historyAttempt])

  function reportActionError(message: string | null, detail?: string) {
    setActionError(message)
    setActionErrorDetail(message ? detail || null : null)
  }

  // Any edit to the draft retires the reason the previous Save was refused.
  const editForm: Dispatch<SetStateAction<AutomationFormState | null>> = (next) => {
    setActionError(null)
    setActionErrorDetail(null)
    setForm(next)
  }

  async function handleSave() {
    if (!form || !workspaceRoot) return
    const trimmedName = form.name.trim()
    const trimmedInstructions = form.instructions.trim()
    const modelId = form.modelId
    const usesCoordinator = /^atm_mission_[0-9a-f]{32}$/.test(form.editingId ?? "")
    if (!trimmedName || !trimmedInstructions || (!usesCoordinator && !modelId)) {
      reportActionError(studioT("studio.remaining.automation.error.requiredFields"))
      return
    }
    const selectedModel = models.find((model) => model.id === modelId) ?? null
    const harnessChoices = listCodevalancheStudioModelHarnessChoices(selectedModel)
    if (!usesCoordinator && selectedModel?.modelChoice && harnessChoices.length > 0 && !form.harnessId) {
      reportActionError(studioT("studio.remaining.automation.stillNeeded", {
        fields: studioT("studio.remaining.automation.aiApp"),
      }))
      return
    }
    if (
      !usesCoordinator && (!selectedModel?.modelChoice
      || selectedModel.modelChoice.connectionId !== form.connectionId
      || !harnessChoices.some((harness) => harness.harnessId === form.harnessId))
    ) {
      reportActionError(studioT("studio.remaining.automation.error.bindingUnavailable"))
      return
    }
    if (!usesCoordinator && !hasCodevalancheDesktopAutomationPermission(form.harnessId, form.nativePermission)) {
      reportActionError(studioT("studio.remaining.automation.error.permissionRequired"))
      return
    }
    // Default (null) is a complete answer: the harness's own default, no level sent.
    const reasoningEffort = resolveAutomationFormReasoningEffort(selectedModel, form.reasoningEffort)
    setIsSaving(true)
    reportActionError(null)
    try {
      const trigger = buildAutomationTriggerFromForm(form)
      const stopCondition = trigger.type === "schedule" ? form.stopCondition.trim() || null : null
      const misfirePolicy = form.misfirePolicy
      const result = form.editingId
        ? await updateCodevalancheStudioAutomation({
          workspaceRoot,
          workspaceId,
          automationId: form.editingId,
          patch: {
            name: trimmedName,
            description: form.description.trim(),
            instructions: form.instructions,
            ...(!usesCoordinator ? { stopCondition, watchFile: form.watchFile || null } : {}),
            trigger,
            ...(!usesCoordinator ? {modelId,
            connectionId: form.connectionId,
            harnessId: form.harnessId,
            reasoningEffort,
            nativePermission: form.nativePermission} : {}),
            misfirePolicy,
            ...buildAutomationTimingPatchFromForm(form),
          },
        })
        : await createCodevalancheStudioAutomation({
          workspaceRoot,
          workspaceId,
          name: trimmedName,
          description: form.description.trim(),
          instructions: form.instructions,
          stopCondition,
          watchFile: form.watchFile || null,
          trigger,
          modelId,
          connectionId: form.connectionId,
          harnessId: form.harnessId,
          reasoningEffort,
          nativePermission: form.nativePermission,
          retryPolicy: buildAutomationRetryPolicyFromForm(form),
          misfirePolicy,
          cooldown: buildAutomationCooldownFromForm(form),
        })
      if (!result.ok) {
        reportActionError(describeCodevalancheStudioAutomationSaveError(result.error), result.error)
        return
      }
      setForm(null)
      await refreshList(workspaceRoot)
    } finally {
      setIsSaving(false)
    }
  }

  async function handleToggleEnabled(item: CodevalancheStudioAutomationListItem, enabled: boolean) {
    if (!workspaceRoot) return
    reportActionError(null)
    const result = await updateCodevalancheStudioAutomation({
      workspaceRoot,
      workspaceId,
      automationId: item.automation.id,
      patch: { enabled },
    })
    if (!result.ok) reportActionError(describeCodevalancheStudioAutomationError(result.error, "update"), result.error)
    await refreshList(workspaceRoot)
  }

  async function handleRunNow(item: CodevalancheStudioAutomationListItem, changeDecision?: { id: string; allow: boolean }) {
    if (!workspaceRoot) return
    reportActionError(null)
    setPendingRunId(item.automation.id)
    try {
      const result = await runCodevalancheStudioAutomationNow({
        workspaceRoot,
        workspaceId,
        automationId: item.automation.id,
        changeDecision,
      })
      if (!result.ok) {
        reportActionError(describeCodevalancheStudioAutomationRunNowError(result.error), result.error)
      }
      await refreshList(workspaceRoot)
    } finally {
      setPendingRunId(null)
    }
  }

  async function handleCancelRun(item: CodevalancheStudioAutomationListItem) {
    // The cancel names the run the user is looking at. If the list is stale the
    // server refuses it — better than stopping a run they never saw.
    const runId = item.running ? item.runningRunId : item.automation.watch?.pendingId
    if (!workspaceRoot || !runId) return
    reportActionError(null)
    setPendingCancelId(item.automation.id)
    try {
      const result = await cancelCodevalancheStudioAutomationRun({
        workspaceRoot,
        workspaceId,
        automationId: item.automation.id,
        runId,
      })
      if (!result.ok) {
        reportActionError(describeCodevalancheStudioAutomationError(result.error, "cancel"), result.error)
      }
      await refreshList(workspaceRoot)
    } finally {
      setPendingCancelId(null)
    }
  }

  async function handleRetryRun(
    item: CodevalancheStudioAutomationListItem,
    run: CodevalancheDesktopAutomationRun,
    options: { useLatestDefinition: boolean },
  ) {
    if (!workspaceRoot) return
    reportActionError(null)
    setPendingRetryRunId(run.runId)
    try {
      const result = await retryCodevalancheStudioAutomationRun({
        workspaceRoot,
        workspaceId,
        automationId: item.automation.id,
        runId: run.runId,
        useLatestDefinition: options.useLatestDefinition,
      })
      if (!result.ok) {
        reportActionError(describeCodevalancheStudioAutomationError(result.error, "retry"), result.error)
      }
      await refreshList(workspaceRoot)
    } finally {
      setPendingRetryRunId(null)
    }
  }

  async function handleDelete() {
    if (!workspaceRoot || !deleteTarget) return
    setIsDeleting(true)
    try {
      const result = await deleteCodevalancheStudioAutomation({
        workspaceRoot,
        workspaceId,
        automationId: deleteTarget.automation.id,
      })
      if (!result.ok) {
        reportActionError(describeCodevalancheStudioAutomationError(result.error, "delete"), result.error)
        return
      }
      setDeleteTarget(null)
      await refreshList(workspaceRoot)
    } finally {
      setIsDeleting(false)
    }
  }

  function openConversationForRun(run: CodevalancheDesktopAutomationRun) {
    if (!run.conversationId || !activeWorkspace) return
    onOpenConversation?.({ workspaceId: activeWorkspace.id, conversationId: run.conversationId })
    onOpenChange(false)
  }

  const healthLine = describeCodevalancheStudioAutomationSchedulerHealth(health, nowMs)
  const healthTitle = healthLine

  const needle = board ? search.trim().toLocaleLowerCase() : ""
  const selectedScope = scopes.options.find(option => option.workspaceId === activeScope?.workspaceId)
  const selectedScopeLabel = selectedScope?.kind === "tasks" ? studioT("studio.core.tasks") : selectedScope?.name ?? studioT("studio.remaining.selectAProject")
  const shownItems = needle ? items.filter((item) => `${item.automation.name} ${item.automation.description ?? ""}`.toLocaleLowerCase().includes(needle)) : items
  const content = (
    <>
          <Banner tone="info">
            <p>{codevalancheStudioAutomationCopy.localBanner}</p>
            {/* Its own single line (Q35): "under a minute ago" and "1 min ago"
                used to rewrap the banner, and every change of height re-centred
                the whole dialog. One truncated line keeps the height fixed. */}
            <p role="status" className="truncate text-ds-neutral-700" title={healthTitle}>{healthLine}</p>
          </Banner>

          {actionError && !form ? (
            <Banner tone="danger"><CodevalancheStudioAutomationError message={actionError} detail={actionErrorDetail} /></Banner>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            {/* Labelled where it stands (Q32): the note under the form says
                runs use "the workspace selected here", and this is where. */}
            <label className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 text-platform-caption text-ds-neutral-500">
                {studioT("studio.remaining.automation.runsIn")}
              </span>
              {form?.editingId ? <span className="text-platform-caption" title={studioT("studio.remaining.automation.scopeLockedWhileEditing")}>{selectedScopeLabel}</span> : <Select
                value={activeScope?.workspaceId || ""}
                // An automation lives in one project's ledger; editing it
                // cannot move it. A new draft follows the switch (Q38).
                onValueChange={(value) => {
                  setProjectWorkspaceId(value)
                  setExpandedRunsFor(null)
                }}
              >
                <SelectTrigger
                  className="min-w-48"
                  aria-label={studioT("studio.remaining.automation.runsIn")}
                  title={form?.editingId ? studioT("studio.remaining.automation.scopeLockedWhileEditing") : undefined}
                >
                  <SelectValue placeholder={studioT("studio.remaining.selectAProject")} />
                </SelectTrigger>
                <SelectContent>
                  {scopes.options.map((option) => (
                    <SelectItem key={option.workspaceId} value={option.workspaceId}>
                      {option.kind === "tasks" ? studioT("studio.core.tasks") : option.name}
                      {option.detail ? (
                        <span className="ms-2 text-ds-neutral-500">{option.detail}</span>
                      ) : null}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>}
            </label>
            <div className="flex-1" />
            {!board && workspaceRoot && form === null ? <Button
              type="button"
              onClick={() => editForm({ ...EMPTY_AUTOMATION_FORM })}
            >
              <Plus className="mr-1 size-[var(--cv-icon)]" aria-hidden />
              {studioT("studio.remaining.newAutomation")}
            </Button> : null}
          </div>

          {!workspaceRoot ? (
            // R3-14 (lane B4): this said "open a folder first" and offered no
            // way to do it. The button is the Studio's own folder picker — the
            // same one the sidebar's "New project" opens.
            <Card
              data-testid="automations-needs-folder"
              className="flex flex-col items-center gap-3 text-center text-platform-caption"
            >
              <p>{studioT("studio.remaining.automation.needsFolder")}</p>
              {onOpenFolder ? (
                <Button
                  type="button"
                  variant="secondary"
                  data-testid="automations-open-folder"
                  onClick={() => {
                    onOpenChange(false)
                    onOpenFolder()
                  }}
                >
                  <FolderOpen className="mr-1 size-[var(--cv-icon)]" aria-hidden />
                  {studioT("studio.remaining.automation.openFolder")}
                </Button>
              ) : null}
            </Card>
          ) : null}

          {form && workspaceRoot ? (
            <CodevalancheStudioAutomationForm
              workspaceRoot={workspaceRoot}
              form={form}
              setForm={editForm}
              models={models}
              modelsRead={modelsRead}
              onRetryModels={() => setModelsRetry((count) => count + 1)}
              isSaving={isSaving}
              error={actionError}
              errorDetail={actionErrorDetail}
              onSave={() => void handleSave()}
              onConnectAi={() => {
                onOpenChange(false)
                window.dispatchEvent(new CustomEvent(CODEVALANCHE_STUDIO_OPEN_SETUP_GUIDE_EVENT, { detail: { slideId: "models" } }))
              }}
            />
          ) : null}
          {workspaceRoot && listRead.phase === "loading" && items.length === 0 ? (
            // Round 8 timed this dialog at over three seconds to open, and for
            // all three of them the panel was a spinner and the words `Loading
            // automations...` centred in 64 px of nothing. The dialog is a LIST
            // of automation cards; drawing card-shaped bones for that wait costs
            // nothing and stops the dialog from resizing when the list lands.
            <LoadingState label={studioT("studio.remaining.loadingAutomations")}><CodevalancheAutomationListSkeleton
              label={studioT("studio.remaining.loadingAutomations")}
              rows={3}
              className="py-1"
            /></LoadingState>
          ) : null}

          {workspaceRoot && listError !== null ? (
            // The shared failure state keeps the list's faithful technical code
            // beside the human sentence, like every other Automations refusal.
            <ErrorState message={<CodevalancheStudioAutomationError inline message={describeCodevalancheStudioAutomationError(listError, "load")} detail={listError} />}
              retryLabel={studioT("studio.core.retry")} onRetry={() => { setListRead({ phase: "loading" }); void refreshList(workspaceRoot) }} />
          ) : null}

          {workspaceRoot && listRead.phase === "ready" && items.length === 0 && !form ? (
            <BlankSlate icon={<CalendarClock aria-hidden />} title={studioT("studio.remaining.noLocalAutomationsYet")}
              description={studioT("studio.remaining.everythingRunsOnThisComputerTryADailyCodeReviewADocs")}
              action={<Button onClick={() => editForm({ ...EMPTY_AUTOMATION_FORM })}>{studioT("studio.remaining.newAutomation")}</Button>} />
          ) : null}

          {needle && shownItems.length === 0 && items.length > 0 ? <BoardEmpty label={studioT("studio.boards.noAutomations")} canClear onClear={() => setSearch("")} /> : null}

          <CodevalancheStudioAutomationList
            items={shownItems}
            models={models}
            nowMs={nowMs}
            expandedRunsFor={expandedRunsFor}
            expandedRuns={expandedRuns}
            expandedOccurrences={expandedOccurrences}
            expandedHistoryLimit={EXPANDED_HISTORY_LIMIT}
            pendingRunId={pendingRunId}
            pendingCancelId={pendingCancelId}
            pendingRetryRunId={pendingRetryRunId}
            onToggleRuns={(automationId) => {
              setExpandedRuns([])
              setExpandedOccurrences([])
              setHistoryRead({ phase: "loading" })
              setExpandedRunsFor(automationId === expandedRunsFor ? null : automationId)
            }}
            historyRead={historyRead}
            onRetryHistory={() => { setHistoryRead({ phase: "loading" }); setHistoryAttempt(attempt => attempt + 1) }}
            onToggleEnabled={(item, enabled) => void handleToggleEnabled(item, enabled)}
            onRunNow={(item, decision) => void handleRunNow(item, decision)}
            onCancelRun={(item) => void handleCancelRun(item)}
            onRetryRun={(item, run, options) => void handleRetryRun(item, run, options)}
            onEdit={(item) => editForm(buildAutomationFormFromItem(item))}
            onDelete={(item) => {
              // The confirmation shows why ITS delete failed, never an earlier action's refusal.
              reportActionError(null)
              setDeleteTarget(item)
            }}
            onOpenRun={openConversationForRun}
          />

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(nextOpen) => {
          if (!isDeleting && !nextOpen) setDeleteTarget(null)
        }}
        title={studioT("studio.remaining.deleteAutomation")}
        objectName={deleteTarget?.automation.name || ""}
        description={studioT("studio.automation.deleteDescription")}
        confirmLabel={studioT("studio.core.delete")}
        pendingLabel={studioT("studio.files.deleting")}
        isPending={isDeleting}
        error={actionError}
        onConfirm={() => void handleDelete()}
        testId="delete-automation-confirm-dialog"
      />
    </>
  )
  if (board) {
    return <BoardFrame testId="board-automations" title={studioT("studio.remaining.automations")}
      subtitle={studioT("studio.boards.automationsSubtitle")}
      action={workspaceRoot && form === null ? <BoardNew onClick={() => editForm({ ...EMPTY_AUTOMATION_FORM })} /> : null}
      tools={<BoardSearch value={search} onChange={setSearch} placeholder={studioT("studio.boards.searchAutomations")} />}>
      <div className="cv-board-automations">{content}</div>
    </BoardFrame>
  }
  return (
    <>
      <DialogHeader>
        <DialogTitle>{studioT("studio.remaining.automations")}</DialogTitle>
        <DialogDescription>
          {studioT("studio.remaining.scheduledPromptsThatRunLocalAgentTasksInYourProjects")}
        </DialogDescription>
      </DialogHeader>
      {content}
    </>
  )
}
