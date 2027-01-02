"use client"
import { codevalancheRouteFetch } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { getStateNotificationClient } from "@/lib/desktop/notifications/stateNotificationClient"

import { LoadingState, ErrorState } from "@/components/ui/screen-states"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { hasCodevalancheDesktopAutomationPermission } from "@/lib/desktop/automations/index.ts"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject, type Dispatch, type SetStateAction } from "react"
import {restoreCodevalancheDialogFocus} from "./useCodevalancheStudioPanelFocusReturn"
import { CalendarClock, FolderOpen, Plus } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { Banner } from "@/components/ui/banner"
import { Card } from "@/components/ui/card"
import { BlankSlate } from "@/components/ui/blank-slate"
import { ChipGroup } from "@/components/ui/chip-group"
import { Skeleton } from "@/components/ui/skeleton"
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
import { AutomationCard, AutomationIdeaCard, automationWaitsForPerson, useAutomationNextRun } from "./CodevalancheStudioAutomationCard"
import { describeSchedule } from "@/lib/desktop/codevalancheDesktopAutomationSchedule.ts"
import { useCodevalancheStudioAutomationDraft } from "./codevalancheStudioAutomationDraft.ts"
import { AutomationPage } from "./codevalancheStudioAutomationPage"
import { AutomationRunHistory, type AutomationRetryError } from "./codevalancheStudioAutomationRuns"
import { CODEVALANCHE_STUDIO_AUTOMATION_IDEAS, CODEVALANCHE_STUDIO_AUTOMATION_IDEAS_BELOW, type CodevalancheStudioAutomationIdea } from "./codevalancheStudioAutomationIdeas.ts"
import { CodevalancheStudioAutomationError } from "./codevalancheStudioAutomationError"
import { CODEVALANCHE_STUDIO_OPEN_SETUP_GUIDE_EVENT } from "./codevalancheStudioNavigationEvents"
import {
  cancelCodevalancheStudioAutomationRun,
  createCodevalancheStudioAutomation,
  deleteCodevalancheStudioAutomation,
  describeCodevalancheStudioAutomationRunNowError,
  describeCodevalancheStudioAutomationSaveError,
  describeCodevalancheStudioAutomationError,
  describeCodevalancheStudioAutomationSchedulerProblem,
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
import { nameCodevalancheStudioUnreadProjects } from "./codevalancheStudioUnreadProjects.ts"
import { buildCodevalancheStudioAutomationScopes, type CodevalancheStudioAutomationScopeOption } from "./codevalancheStudioAutomationScope"
import { BoardEmpty, BoardFrame, BoardNew, BoardProject, BoardSearch } from "./CodevalancheStudioHomeBoards"
import { useCodevalancheStudioHomeBoardPresses } from "./codevalancheStudioHomeBoardsStore.ts"

const LIST_REFRESH_IDLE_MS = 12_000
const LIST_REFRESH_RUNNING_MS = 5_000
/** Runs and skipped/deferred occurrences shown when a card's history is open. */
const EXPANDED_HISTORY_LIMIT = 20
/** Every project's list is a read of its own; only a few at a time. */
const LISTS_AT_ONCE = 4

/** One project beside its folder (ui-1141): several projects may share a folder and each has its own automations. */
type AutomationScope = CodevalancheStudioAutomationScopeOption & { readonly key: string }
type ScopeList = {
  readonly items: CodevalancheStudioAutomationListItem[]
  readonly health: CodevalancheStudioAutomationSchedulerHealth | null
  readonly read: CodevalancheStudioAutomationRead
}
type AutomationRow = { readonly scope: AutomationScope; readonly item: CodevalancheStudioAutomationListItem }
type Filters = { readonly search: string; readonly chip: "all" | "on" | "paused" | "waiting" }
const NO_FILTERS: Filters = { search: "", chip: "all" }
const UNREAD: ScopeList = { items: [], health: null, read: { phase: "loading" } }
const failureOf = ({ read }: ScopeList) => read.phase === "failed" ? read.error : null

function matchesChip({ item }: AutomationRow, chip: Filters["chip"]): boolean {
  return chip === "all" || (chip === "waiting" ? automationWaitsForPerson(item) : item.automation.enabled === (chip === "on"))
}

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
  /** Opens a project from the page of an automation that runs in it. */
  onOpenProject?: (workspaceId: string) => void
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
  onOpenProject,
  board,
}: CodevalancheStudioAutomationsDialogProps) {
  // One "Tasks" entry and the projects by name, never the storage names of
  // individual tasks (Q37). See codevalancheStudioAutomationScope.ts.
  const scopes = useMemo(
    () => buildCodevalancheStudioAutomationScopes({ workspaces, selectedWorkspaceId }),
    [workspaces, selectedWorkspaceId],
  )
  const places = useMemo(() => scopes.options.map((option): AutomationScope => ({ ...option, key: `${option.workspaceId}\u0000${option.rootDir}` })), [scopes])
  // A project without its folder says so where it is opened; here nothing of it can be read, and Retry cannot bring it back.
  const options = useMemo(() => places.filter(place => !place.folderMissing), [places])
  // On the board nothing chosen means every project; the dialog always shows one.
  const [chosen, setChosen] = useState("")
  const said = useAutomationNextRun()
  useEffect(()=>{if(!open)setChosen("")},[open])
  const scopeOf = (id: string | null) => options.find((option) => option.workspaceId === id) ?? null
  const chosenScope = scopeOf(chosen)
  const activeScope = chosenScope ?? scopeOf(scopes.defaultWorkspaceId)
  const view = board && !chosenScope ? options : activeScope ? [activeScope] : []
  const viewKey = JSON.stringify(view.map(scope => scope.key))
  const viewRef = useRef<readonly AutomationScope[]>(view)
  viewRef.current = view
  const inView = (scope: AutomationScope) => viewRef.current.some(({ key }) => key === scope.key)
  const nameOf = (scope: CodevalancheStudioAutomationScopeOption) => scope.kind === "tasks" ? studioT("studio.core.tasks") : scope.name ?? ""

  const [lists, setLists] = useState<ReadonlyMap<string, ScopeList>>(() => new Map())
  const listOf = (scope: AutomationScope) => lists.get(scope.key) ?? UNREAD
  const rows: AutomationRow[] = view.flatMap(scope => listOf(scope).items.map(item => ({ scope, item })))
  const allRead = view.every(scope => listOf(scope).read.phase === "ready")
  const loading = view.some(scope => listOf(scope).read.phase === "loading")
  const [actionError, setActionError] = useState<string | null>(null)
  const [actionErrorDetail, setActionErrorDetail] = useState<string | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const [draft, draftStore] = useCodevalancheStudioAutomationDraft(!!board)
  const { saving: isSaving } = draft
  const form = draft.aside ? null : draft.form
  // Where the board's form saves. In the dialog a new draft follows the picker above it (Q38).
  // A folder lost meanwhile does not send the draft to another project: Save says why it cannot.
  const target = board ? draft.project : chosen || draft.project
  const lostScope = draft.form ? places.find(place => place.folderMissing && place.workspaceId === target) : undefined
  const formScope = lostScope ?? (board ? scopeOf(draft.project) : null) ?? activeScope
  const [models, setModels] = useState<CodevalancheChatModelOption[]>([])
  const [modelsRead, setModelsRead] = useState<"loading" | "failed" | "ready">("loading")
  const [modelsRetry, setModelsRetry] = useState(0)

  const [expandedHistory, setExpandedHistory] = useState<{ scope: string; automationId: string } | null>(null)
  const expandedScope = expandedHistory ? view.find(scope => scope.key === expandedHistory.scope) ?? null : null
  const expandedRunsFor = expandedScope ? expandedHistory!.automationId : null
  const expandedItems = expandedScope ? listOf(expandedScope).items : null
  const [expandedRuns, setExpandedRuns] = useState<CodevalancheDesktopAutomationRun[]>([])
  const [expandedOccurrences, setExpandedOccurrences] = useState<CodevalancheDesktopAutomationOccurrenceEntry[]>([])
  const [historyRead, setHistoryRead] = useState<CodevalancheStudioAutomationRead>({ phase: "loading" })
  const [historyAttempt, setHistoryAttempt] = useState(0)
  const [pendingStarts, setPendingStarts] = useState<ReadonlySet<string>>(() => new Set())
  const [pendingToggles, setPendingToggles] = useState<ReadonlySet<string>>(() => new Set())
  const startKey = (scope: AutomationScope, id: string) => JSON.stringify([scope.key, id])
  const [pendingCancels, setPendingCancels] = useState<ReadonlySet<string>>(() => new Set())
  const [pendingRetries, setPendingRetries] = useState<ReadonlySet<string>>(() => new Set())
  const [retryErrors, setRetryErrors] = useState<(AutomationRetryError & { scope: string })[]>([])
  const retryKey = (scope: AutomationScope, id: string, runId: string) => JSON.stringify([scope.key, id, runId])
  const [deleteTarget, setDeleteTarget] = useState<AutomationRow | null>(null)
  const [isDeleting, setIsDeleting] = useState(false)
  const [filters, setFilters] = useState(NO_FILTERS)

  // A press on the section's own button leads back to its list, except from a draft.
  const presses = useCodevalancheStudioHomeBoardPresses("automations")
  const [seenPresses, setSeenPresses] = useState(presses)
  if (presses !== seenPresses) {
    setSeenPresses(presses)
    if (board && !form) setExpandedHistory(null)
  }

  // One request per project and refresh: the list answers with the scheduler's
  // heartbeat beside it (Q39).
  const listReads = useRef(new Map<string, number>())
  const failedLists = useRef(new Set<string>())
  const listsRef = useRef(lists)
  listsRef.current = lists
  const refreshList = useCallback(async (scope: AutomationScope, signal?: AbortSignal) => {
    const seq = (listReads.current.get(scope.key) ?? 0) + 1
    listReads.current.set(scope.key, seq)
    const list = await fetchCodevalancheStudioAutomations({ workspaceRoot: scope.rootDir, workspaceId: scope.workspaceId, ...(signal ? { signal } : {}) })
    if (signal?.aborted || seq !== listReads.current.get(scope.key) || !viewRef.current.some(({ key }) => key === scope.key)) return
    if (list.ok) failedLists.current.delete(scope.key)
    else failedLists.current.add(scope.key)
    // One project that answers does not vouch for another that did not.
    getStateNotificationClient().reportRead('automation-health', !viewRef.current.some(({ key }) => failedLists.current.has(key)))
    setNowMs(Date.now())
    setLists(current => new Map(current).set(scope.key, list.ok
      ? { items: list.items, health: list.health ?? null, read: list.incomplete ? { phase: "failed", error: "" } : { phase: "ready" } }
      : { ...(current.get(scope.key) ?? UNREAD), read: { phase: "failed", error: list.error ?? "" } }))
  }, [])
  const refreshLists = useCallback(async (signal?: AbortSignal) => {
    const left = [...viewRef.current]
    await Promise.all(Array.from({ length: Math.min(LISTS_AT_ONCE, left.length) }, async () => {
      for (let scope = left.shift(); scope && !signal?.aborted; scope = left.shift()) await refreshList(scope, signal)
    }))
  }, [refreshList])
  function retryList(scope: AutomationScope) {
    setLists(current => new Map(current).set(scope.key, { ...(current.get(scope.key) ?? UNREAD), read: { phase: "loading" } }))
    void refreshList(scope)
  }

  // Retire what belongs to a project that is no longer shown before painting the others.
  useLayoutEffect(() => {
    const shown = (key: string) => viewRef.current.some(scope => scope.key === key)
    setLists(current => new Map([...current].filter(([key]) => shown(key))))
    setExpandedHistory(current => current && shown(current.scope) ? current : null)
    setRetryErrors(current => current.filter(error => shown(error.scope)))
  }, [viewKey])
  useEffect(() => {
    if (!open || !viewRef.current.length) return
    setLists(current => new Map([...current].map(([key, list]) => [key, failureOf(list) === null ? list : { ...list, read: { phase: "loading" } }])))
    return observeCodevalancheStudioAutomationList(
      refreshLists,
      () => Math.max(viewRef.current.length * 1_000,
        [...listsRef.current.values()].some(list => list.items.some(item => item.running)) ? LIST_REFRESH_RUNNING_MS : LIST_REFRESH_IDLE_MS),
    )
  }, [open, viewKey, refreshLists])
  const { saved } = draft
  const readSave = useRef(saved)
  useEffect(() => {
    if (saved === readSave.current) return
    readSave.current = saved
    const scope = viewRef.current.find(({ key }) => key === saved?.project)
    if (scope) void refreshList(scope)
  }, [saved, refreshList])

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
      draftStore.close()
      setActionError(null)
      setActionErrorDetail(null)
      setExpandedHistory(null)
      setRetryErrors([])
      setDeleteTarget(null)
    }
  }, [open, draftStore])

  const expandedScopeKey = expandedScope?.key
  useEffect(() => {
    const [workspaceId, workspaceRoot] = expandedScopeKey?.split("\u0000") ?? []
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
      setHistoryRead(result.incomplete ? { phase: "failed", error: "" } : { phase: "ready" })
      setExpandedRuns(result.runs)
      setExpandedOccurrences(result.occurrences)
    })
    return () => {
      cancelled = true
    }
  }, [open, expandedScopeKey, expandedRunsFor, expandedItems, historyAttempt])

  function reportActionError(message: string | null, detail?: string) {
    setActionError(message)
    setActionErrorDetail(message ? detail || null : null)
  }
  // A late refusal is told on its own page or in the list, never on another automation's page.
  const openedRef = useRef(expandedHistory)
  openedRef.current = expandedHistory
  function reportRefusal({ scope, item }: AutomationRow, message: string, detail?: string) {
    const opened = board ? openedRef.current : null
    if (!opened || (opened.scope === scope.key && opened.automationId === item.automation.id)) reportActionError(message, detail)
  }

  // Any edit to the draft retires the reason the previous Save was refused.
  const editForm: Dispatch<SetStateAction<AutomationFormState | null>> = (next) => {
    const form = typeof next === "function" ? next(draftStore.read().form) : next
    if (form) draftStore.change({ form, refusal: null })
    else draftStore.close()
  }
  const refuseSave = (message: string, detail?: string) => draftStore.change({ refusal: { message, detail: detail || null } })

  function writeNew(idea?: CodevalancheStudioAutomationIdea) {
    reportActionError(null)
    if (draftStore.resume()) return
    draftStore.open({ ...EMPTY_AUTOMATION_FORM, ...(idea ? {
      name: studioT(idea.nameKey), instructions: studioT(idea.askKey), preset: idea.trigger.preset,
      time: idea.trigger.time ?? EMPTY_AUTOMATION_FORM.time, weekday: String(idea.trigger.weekday ?? EMPTY_AUTOMATION_FORM.weekday),
    } : {}) }, activeScope?.workspaceId ?? "")
  }

  async function handleSave() {
    if (!form || !formScope || isSaving) return
    const scope = formScope
    const sent = draftStore.opened()
    const { workspaceId, rootDir: workspaceRoot } = scope
    const trimmedName = form.name.trim()
    const trimmedInstructions = form.instructions.trim()
    const modelId = form.modelId
    const usesCoordinator = /^atm_mission_[0-9a-f]{32}$/.test(form.editingId ?? "")
    if (!trimmedName || !trimmedInstructions || (!usesCoordinator && !modelId)) {
      refuseSave(studioT("studio.remaining.automation.error.requiredFields"))
      return
    }
    const selectedModel = models.find((model) => model.id === modelId) ?? null
    const harnessChoices = listCodevalancheStudioModelHarnessChoices(selectedModel)
    if (!usesCoordinator && selectedModel?.modelChoice && harnessChoices.length > 0 && !form.harnessId) {
      refuseSave(studioT("studio.remaining.automation.stillNeeded", {
        fields: studioT("studio.remaining.automation.aiApp"),
      }))
      return
    }
    if (
      !usesCoordinator && (!selectedModel?.modelChoice
      || selectedModel.modelChoice.connectionId !== form.connectionId
      || !harnessChoices.some((harness) => harness.harnessId === form.harnessId))
    ) {
      refuseSave(studioT("studio.remaining.automation.error.bindingUnavailable"))
      return
    }
    if (!usesCoordinator && !hasCodevalancheDesktopAutomationPermission(form.harnessId, form.nativePermission)) {
      refuseSave(studioT("studio.remaining.automation.error.permissionRequired"))
      return
    }
    // Default (null) is a complete answer: the harness's own default, no level sent.
    const reasoningEffort = resolveAutomationFormReasoningEffort(selectedModel, form.reasoningEffort)
    draftStore.change({ saving: true, sentAt: performance.now(), refusal: null })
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
        if (sent === draftStore.opened()) refuseSave(describeCodevalancheStudioAutomationSaveError(result.error), result.error)
        return
      }
      if (sent === draftStore.opened()) {
        draftStore.close(scope.key)
        // The new one is on screen, even when the list was showing another project.
        if (board && !form.editingId && chosen && chosen !== workspaceId) setChosen(workspaceId)
      }
    } finally {
      if (sent === draftStore.opened()) draftStore.change({ saving: false, aside: false })
    }
  }

  async function handleToggleEnabled(row: AutomationRow, enabled: boolean) {
    const { scope, item } = row
    const key = startKey(scope, item.automation.id)
    if (pendingToggles.has(key)) return
    setPendingToggles(current => new Set(current).add(key))
    reportActionError(null)
    try {
      const result = await updateCodevalancheStudioAutomation({
        workspaceRoot: scope.rootDir,
        workspaceId: scope.workspaceId,
        automationId: item.automation.id,
        patch: { enabled },
      })
      if (!inView(scope)) return
      if (!result.ok) reportRefusal(row, describeCodevalancheStudioAutomationError(result.error, "update"), result.error)
      await refreshList(scope)
    } finally {
      setPendingToggles(current => {
        const next = new Set(current)
        next.delete(key)
        return next
      })
    }
  }

  async function handleRunNow(row: AutomationRow, changeDecision?: { id: string; allow: boolean }) {
    const { scope, item } = row
    const key = startKey(scope, item.automation.id)
    if (pendingStarts.has(key)) return
    reportActionError(null)
    setPendingStarts(current => new Set(current).add(key))
    try {
      const result = await runCodevalancheStudioAutomationNow({
        workspaceRoot: scope.rootDir,
        workspaceId: scope.workspaceId,
        automationId: item.automation.id,
        changeDecision,
      })
      if (!inView(scope)) return
      if (!result.ok) {
        reportRefusal(row, describeCodevalancheStudioAutomationRunNowError(result.error), result.error)
      }
      await refreshList(scope)
    } finally {
      setPendingStarts(current => {
        const next = new Set(current)
        next.delete(key)
        return next
      })
    }
  }

  async function handleCancelRun(row: AutomationRow) {
    const { scope, item } = row
    // The cancel names the run the user is looking at. If the list is stale the
    // server refuses it — better than stopping a run they never saw.
    const runId = item.running ? item.runningRunId : item.automation.watch?.pendingId
    if (!runId) return
    const key = retryKey(scope, item.automation.id, runId)
    if (pendingCancels.has(key)) return
    reportActionError(null)
    setPendingCancels(current => new Set(current).add(key))
    try {
      const result = await cancelCodevalancheStudioAutomationRun({
        workspaceRoot: scope.rootDir,
        workspaceId: scope.workspaceId,
        automationId: item.automation.id,
        runId,
      })
      if (!inView(scope)) return
      if (!result.ok) {
        reportRefusal(row, describeCodevalancheStudioAutomationError(result.error, "cancel"), result.error)
      }
      await refreshList(scope)
    } finally {
      setPendingCancels(current => {
        const next = new Set(current)
        next.delete(key)
        return next
      })
    }
  }

  async function handleRetryRun(
    { scope, item }: AutomationRow,
    run: CodevalancheDesktopAutomationRun,
    options: { useLatestDefinition: boolean },
  ) {
    const key = retryKey(scope, item.automation.id, run.runId)
    if (pendingRetries.has(key)) return
    reportActionError(null)
    setRetryErrors(current => current.filter(error => JSON.stringify([error.scope, error.automationId, error.runId]) !== key))
    setPendingRetries(current => new Set(current).add(key))
    try {
      const result = await retryCodevalancheStudioAutomationRun({
        workspaceRoot: scope.rootDir,
        workspaceId: scope.workspaceId,
        automationId: item.automation.id,
        runId: run.runId,
        useLatestDefinition: options.useLatestDefinition,
      })
      if (!inView(scope)) return
      if (!result.ok) {
        const message = describeCodevalancheStudioAutomationError(result.error, "retry")
        setRetryErrors(current => [...current, {
          scope: scope.key, automationId: item.automation.id, runId: run.runId, message, detail: result.error ?? null,
        }])
      }
      await refreshList(scope)
    } finally {
      setPendingRetries(current => {
        const next = new Set(current)
        next.delete(key)
        return next
      })
    }
  }

  async function handleDelete() {
    if (!deleteTarget) return
    const { scope, item } = deleteTarget
    setIsDeleting(true)
    try {
      const result = await deleteCodevalancheStudioAutomation({
        workspaceRoot: scope.rootDir,
        workspaceId: scope.workspaceId,
        automationId: item.automation.id,
      })
      if (!result.ok) {
        reportActionError(describeCodevalancheStudioAutomationError(result.error, "delete"), result.error)
        return
      }
      setDeleteTarget(null)
      setExpandedHistory(null)
      await refreshList(scope)
    } finally {
      setIsDeleting(false)
    }
  }

  function openConversationForRun(scope: AutomationScope, run: CodevalancheDesktopAutomationRun) {
    if (!run.conversationId) return
    onOpenConversation?.({ workspaceId: scope.workspaceId, conversationId: run.conversationId })
    onOpenChange(false)
  }

  /** Opens one automation's runs: its page on the board, its history in the dialog. */
  function showRuns(next: { scope: string; automationId: string } | null) {
    setRetryErrors([])
    setExpandedRuns([])
    setExpandedOccurrences([])
    setHistoryRead({ phase: "loading" })
    setExpandedHistory(next)
  }
  function askToDelete(row: AutomationRow) {
    // The confirmation shows why ITS delete failed, never an earlier action's refusal.
    reportActionError(null)
    setDeleteTarget(row)
  }
  function edit({ scope, item }: AutomationRow) {
    reportActionError(null)
    if (draftStore.resume()) return
    draftStore.open(buildAutomationFormFromItem(item), scope.workspaceId)
  }

  const problem = view.map(scope => describeCodevalancheStudioAutomationSchedulerProblem(listOf(scope).health, nowMs)).find(Boolean)
  const notice = problem ? <p role="status" className="cv-auto-problem" title={problem} data-testid="automations-problem">
    {problem} <Button type="button" variant="link" size="unstyled" onClick={() => void refreshLists()}>{studioT("studio.remaining.tryAgain")}</Button>
  </p> : undefined
  const refusal = actionError && !form && !deleteTarget ? (
    <Banner tone="danger"><CodevalancheStudioAutomationError message={actionError} detail={actionErrorDetail} /></Banner>
  ) : null
  const unread = view.filter(scope => failureOf(listOf(scope)) !== null)
  const failures = unread.length > 1
    ? <ErrorState message={studioT("studio.boards.pagesUnread", { projects: nameCodevalancheStudioUnreadProjects(unread.map(nameOf)) })}
      retryLabel={studioT("studio.core.retry")} onRetry={() => unread.forEach(retryList)} />
    // The shared failure state keeps the list's faithful technical code
    // beside the human sentence, like every other Automations refusal.
    : unread.map(scope => <ErrorState key={scope.key} message={<>{view.length > 1 ? <b className="me-2"><bdi>{nameOf(scope)}</bdi></b> : null}
      <CodevalancheStudioAutomationError inline message={describeCodevalancheStudioAutomationError(failureOf(listOf(scope))!, "load")} detail={failureOf(listOf(scope))} /></>}
      retryLabel={studioT("studio.core.retry")} onRetry={() => retryList(scope)} />)
  // R3-14 (lane B4): this said "open a folder first" and offered no
  // way to do it. The button is the Studio's own folder picker — the
  // same one the sidebar's "New project" opens.
  const needsFolder = activeScope ? null : <div data-testid="automations-needs-folder" className="flex flex-col items-start gap-3">
    <p>{studioT("studio.remaining.automation.needsFolder")}</p>
    {onOpenFolder ? <Button type="button" variant="secondary" data-testid="automations-open-folder" onClick={() => { onOpenChange(false); onOpenFolder() }}>
      <FolderOpen className="mr-1 size-[var(--cv-icon)]" aria-hidden />{studioT("studio.remaining.automation.openFolder")}
    </Button> : null}
  </div>
  const locked = <span className="text-platform-caption" title={studioT("studio.remaining.automation.scopeLockedWhileEditing")}><bdi>{formScope ? nameOf(formScope) : ""}</bdi></span>
  // An automation lives in one project's ledger; editing it cannot move it.
  const pickProject = (value: string, onChange: (value: string) => void) => <Select value={value} onValueChange={onChange}>
    <SelectTrigger className="min-w-48" aria-label={studioT("studio.remaining.automation.runsIn")}>
      <SelectValue placeholder={studioT("studio.remaining.selectAProject")} />
    </SelectTrigger>
    <SelectContent>
      {(lostScope ? [...options, lostScope] : options).map((option) => (
        <SelectItem key={option.workspaceId} value={option.workspaceId}>
          {nameOf(option)}
          {option.detail ? <span className="ms-2 text-ds-neutral-500">{option.detail}</span> : null}
        </SelectItem>
      ))}
    </SelectContent>
  </Select>
  const formView = form && formScope ? (
    <CodevalancheStudioAutomationForm
      workspaceRoot={formScope.rootDir}
      form={form}
      setForm={editForm}
      models={models}
      modelsRead={modelsRead}
      onRetryModels={() => setModelsRetry((count) => count + 1)}
      isSaving={isSaving}
      error={draft.refusal?.message ?? null}
      errorDetail={draft.refusal?.detail ?? null}
      onSave={() => void handleSave()}
      onConnectAi={() => {
        onOpenChange(false)
        window.dispatchEvent(new CustomEvent(CODEVALANCHE_STUDIO_OPEN_SETUP_GUIDE_EVENT, { detail: { slideId: "models" } }))
      }}
      page={board ? { place: { workspaceId: formScope.workspaceId, name: nameOf(formScope) }, runsIn: form.editingId ? locked : pickProject(formScope.workspaceId, project => draftStore.change({ project })) } : undefined}
    />
  ) : null
  const confirmDelete = <ConfirmDialog
    open={deleteTarget !== null}
    onOpenChange={(nextOpen) => {
      if (!isDeleting && !nextOpen) setDeleteTarget(null)
    }}
    title={studioT("studio.remaining.deleteAutomation")}
    objectName={deleteTarget?.item.automation.name || ""}
    description={studioT("studio.automation.deleteDescription")}
    confirmLabel={studioT("studio.core.delete")}
    pendingLabel={studioT("studio.files.deleting")}
    isPending={isDeleting}
    error={actionError}
    onConfirm={() => void handleDelete()}
    testId="delete-automation-confirm-dialog"
  />
  const cancelable = (item: CodevalancheStudioAutomationListItem) => item.running ? item.runningRunId : item.automation.watch?.pendingId

  if (board) {
    const opened = rows.find(row => row.scope.key === expandedScopeKey && row.item.automation.id === expandedRunsFor)
    const home = { label: studioT("studio.remaining.automations"), onClick: () => { if (form && !draftStore.leave()) return; reportActionError(null); showRuns(null) } }
    const shared = { testId: "board-automations", subtitle: studioT("studio.boards.automationsSubtitle"), notice }
    if (formView) {
      return <BoardFrame {...shared} title={studioT(form!.editingId ? "studio.remaining.edit" : "studio.remaining.newAutomation")} page="form"
        path={[home, ...(opened && opened.item.automation.id === form!.editingId ? [{ label: opened.item.automation.name, onClick: () => void draftStore.leave() }] : [])]}>{formView}</BoardFrame>
    }
    if (opened) {
      const { scope, item } = opened
      const id = item.automation.id
      const canceled = cancelable(item)
      return <BoardFrame {...shared} subtitle={describeSchedule(item.automation.trigger, "", said)} title={item.automation.name} page={startKey(scope, id)} path={[home]}>
        <div className="cv-board-automations">
          {refusal}{failures}
          <AutomationPage item={item} place={{ workspaceId: scope.workspaceId, name: nameOf(scope) }} models={models} nowMs={nowMs}
            starting={pendingStarts.has(startKey(scope, id))} toggling={pendingToggles.has(startKey(scope, id))}
            canceling={Boolean(canceled && pendingCancels.has(retryKey(scope, id, canceled)))}
            onRunNow={decision => void handleRunNow(opened, decision)} onCancelRun={() => void handleCancelRun(opened)}
            onToggle={enabled => void handleToggleEnabled(opened, enabled)} onEdit={() => edit(opened)} onDelete={() => askToDelete(opened)}
            onOpenPlace={onOpenProject && scope.kind === "project" ? () => onOpenProject(scope.workspaceId) : undefined}
            history={<AutomationRunHistory item={item} models={models} runs={expandedRuns} occurrences={expandedOccurrences} limit={EXPANDED_HISTORY_LIMIT}
              read={historyRead} onRetryRead={() => { setHistoryRead({ phase: "loading" }); setHistoryAttempt(attempt => attempt + 1) }}
              emptyText={studioT("studio.automations.noRuns")} retryErrors={retryErrors}
              isRetryPending={runId => pendingRetries.has(retryKey(scope, id, runId))}
              onRetryRun={(run, choice) => void handleRetryRun(opened, run, choice)} onOpenRun={run => openConversationForRun(scope, run)} />} />
          {confirmDelete}
        </div>
      </BoardFrame>
    }
    const needle = filters.search.trim().toLocaleLowerCase()
    const shown = rows.filter(({ scope, item }) => matchesChip({ scope, item }, filters.chip) && (!needle || `${item.automation.name} ${item.automation.description ?? ""}`.toLocaleLowerCase().includes(needle)))
    const filtered = Boolean(needle) || filters.chip !== "all"
    const names = new Set(rows.map(row => row.item.automation.name))
    const ideas = filtered || !allRead || rows.length >= CODEVALANCHE_STUDIO_AUTOMATION_IDEAS_BELOW ? [] : CODEVALANCHE_STUDIO_AUTOMATION_IDEAS.filter(idea => !names.has(studioT(idea.nameKey)))
    return <BoardFrame {...shared} title={studioT("studio.remaining.automations")}
      action={activeScope ? <BoardNew label={studioT("studio.remaining.newAutomation")} onClick={() => writeNew()} /> : null}
      search={<BoardSearch value={filters.search} onChange={search => setFilters(current => ({ ...current, search }))} placeholder={studioT("studio.boards.searchAutomations")} />}
      filters={<ChipGroup value={filters.chip} onValueChange={chip => setFilters(current => ({ ...current, chip }))} ariaLabel={studioT("studio.remaining.automations")} options={[
        { value: "all", label: studioT("studio.boards.filterAll") }, { value: "on", label: studioT("studio.control.effort.on") },
        { value: "paused", label: studioT("studio.activity.automationPaused") }, { value: "waiting", label: studioT("studio.boards.filterWaiting") }]} />}
      end={options.length > 1 ? <BoardProject label={studioT("studio.remaining.automation.runsIn")} value={chosen} onChange={value => { setChosen(value); reportActionError(null) }}
        projects={options.map(option => ({ id: option.workspaceId, name: option.detail ? `${nameOf(option)} · ${option.detail}` : nameOf(option) }))} /> : null}>
      <div className="cv-board-automations">
        {needsFolder}{refusal}{failures}
        {loading && rows.length === 0 ? <LoadingState label={studioT("studio.remaining.loadingAutomations")}><div className="cv-board-tiles">
          {Array.from({ length: 4 }, (_, index) => <Skeleton key={index} className="cv-board-wait-card" />)}</div></LoadingState> : null}
        {shown.length ? <div className="cv-board-tiles">{shown.map(row => <AutomationCard key={startKey(row.scope, row.item.automation.id)} item={row.item}
          place={{ workspaceId: row.scope.workspaceId, name: nameOf(row.scope) }} toggling={pendingToggles.has(startKey(row.scope, row.item.automation.id))}
          onOpen={() => showRuns({ scope: row.scope.key, automationId: row.item.automation.id })} onToggle={enabled => void handleToggleEnabled(row, enabled)} />)}</div> : null}
        {!shown.length && (rows.length > 0 || (filtered && allRead && activeScope)) ? <BoardEmpty label={studioT("studio.boards.noAutomations")} canClear onClear={() => { setFilters(NO_FILTERS); setChosen("") }} /> : null}
        {activeScope && ideas.length ? <section className="cv-auto-ideas" data-testid="automation-ideas"><h3>{studioT(rows.length ? "studio.automations.ideas" : "studio.automations.pickOne")}</h3>
          <div className="cv-board-tiles">{ideas.map(idea => <AutomationIdeaCard key={idea.id} trigger={idea.trigger} name={studioT(idea.nameKey)} ask={studioT(idea.askKey)} onOpen={() => writeNew(idea)} />)}</div></section> : null}
        {confirmDelete}
      </div>
    </BoardFrame>
  }

  const dialogRow = (item: CodevalancheStudioAutomationListItem): AutomationRow => ({ scope: activeScope!, item })
  return (
    <>
      <DialogHeader>
        <DialogTitle>{studioT("studio.remaining.automations")}</DialogTitle>
        <DialogDescription>
          {studioT("studio.remaining.scheduledPromptsThatRunLocalAgentTasksInYourProjects")}
        </DialogDescription>
      </DialogHeader>
      {notice}
      {refusal}
      <div className="flex flex-wrap items-center gap-2">
        {/* Labelled where it stands (Q32): the note under the form says
            runs use "the workspace selected here", and this is where. */}
        <label className="flex min-w-0 items-center gap-2">
          <span className="shrink-0 text-platform-caption text-ds-neutral-500">{studioT("studio.remaining.automation.runsIn")}</span>
          {form?.editingId ? locked : pickProject((lostScope ?? activeScope)?.workspaceId ?? "", (value) => {
            setChosen(value)
            setExpandedHistory(null)
            if (!form) reportActionError(null)
          })}
        </label>
        <div className="flex-1" />
        {activeScope && form === null ? <Button type="button" onClick={() => writeNew()}>
          <Plus className="mr-1 size-[var(--cv-icon)]" aria-hidden />
          {studioT("studio.remaining.newAutomation")}
        </Button> : null}
      </div>
      {needsFolder ? <Card>{needsFolder}</Card> : null}
      {formView}
      {loading && rows.length === 0 ? (
        // The dialog is a LIST of automation cards; card-shaped bones keep it
        // from resizing when the list lands.
        <LoadingState label={studioT("studio.remaining.loadingAutomations")}><CodevalancheAutomationListSkeleton
          label={studioT("studio.remaining.loadingAutomations")}
          rows={3}
          className="py-1"
        /></LoadingState>
      ) : null}
      {failures}
      {activeScope && allRead && rows.length === 0 && !form ? (
        <BlankSlate icon={<CalendarClock aria-hidden />} title={studioT("studio.remaining.noLocalAutomationsYet")}
          description={studioT("studio.remaining.everythingRunsOnThisComputerTryADailyCodeReviewADocs")}
          action={<Button onClick={() => writeNew()}>{studioT("studio.remaining.newAutomation")}</Button>} />
      ) : null}
      {activeScope ? <CodevalancheStudioAutomationList
        items={rows.map(row => row.item)}
        models={models}
        nowMs={nowMs}
        expandedRunsFor={expandedRunsFor}
        expandedRuns={expandedRuns}
        expandedOccurrences={expandedOccurrences}
        expandedHistoryLimit={EXPANDED_HISTORY_LIMIT}
        pendingRunId={null}
        pendingCancelId={null}
        isStartPending={id => pendingStarts.has(startKey(activeScope, id))}
        isTogglePending={id => pendingToggles.has(startKey(activeScope, id))}
        isCancelPending={(id, runId) => pendingCancels.has(retryKey(activeScope, id, runId))}
        isRetryPending={(id, runId) => pendingRetries.has(retryKey(activeScope, id, runId))}
        retryErrors={retryErrors}
        onToggleRuns={(automationId) => showRuns(automationId && automationId !== expandedRunsFor ? { scope: activeScope.key, automationId } : null)}
        historyRead={historyRead}
        onRetryHistory={() => { setHistoryRead({ phase: "loading" }); setHistoryAttempt(attempt => attempt + 1) }}
        onToggleEnabled={(item, enabled) => void handleToggleEnabled(dialogRow(item), enabled)}
        onRunNow={(item, decision) => void handleRunNow(dialogRow(item), decision)}
        onCancelRun={(item) => void handleCancelRun(dialogRow(item))}
        onRetryRun={(item, run, choice) => void handleRetryRun(dialogRow(item), run, choice)}
        onEdit={(item) => edit(dialogRow(item))}
        onDelete={(item) => askToDelete(dialogRow(item))}
        onOpenRun={run => openConversationForRun(activeScope, run)}
      /> : null}
      {confirmDelete}
    </>
  )
}
