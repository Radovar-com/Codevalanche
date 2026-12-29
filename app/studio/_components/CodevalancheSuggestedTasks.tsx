"use client"

import { createContext, useCallback, useContext, useMemo, useState, useSyncExternalStore, type ReactNode } from "react"
import { Button } from "@/components/ui/button"
import { DisclosureChevron } from "@/components/ui/disclosure-chevron"
import { ChevronDown, X } from "@/components/ui/icons"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { loadCodevalancheAgentRunSteps, readCodevalancheAgentRunSteps, useCodevalancheAgentRunSteps } from "./codevalancheAgentRunStepsStore"
import { readSuggestedTasks, type SuggestedTask } from "./suggestedTasks"
import {
  beginTask, dismissTask, readTaskRecords, readTaskValue, subscribeToTasks, taskChatKey, taskGroupKey,
  taskStarting, type TaskAttempt, type StartedSuggestion,
} from "./suggestedTaskState"

export type SuggestedTaskActions = {
  scope: string
  disabled?: boolean
  start: (task: SuggestedTask, destination: "here" | "new", attempt: TaskAttempt) => Promise<boolean>
  open: (target: string) => void
  progress: (key: string, row: StartedSuggestion) => ReactNode
}
export const SuggestedTaskContext = createContext<SuggestedTaskActions | null>(null)

function useTaskValue(key: string) {
  const subscribe = useCallback((notify: ()=>void)=>subscribeToTasks(key,notify),[key])
  return useSyncExternalStore(subscribe,()=>key ? readTaskValue(key) : null,()=>null)
}

export function useSuggestedTaskChat() {
  const actions = useContext(SuggestedTaskContext)
  return useTaskValue(actions ? taskChatKey(actions.scope) : "") === "1"
}

export function SuggestedTasks({runId,historical = false}: {runId: string; historical?: boolean}) {
  const actions = useContext(SuggestedTaskContext)
  if (!actions) return null
  const group = taskGroupKey(actions.scope,runId)
  return <TaskList key={group} group={group} actions={actions} runId={runId} historical={historical}/>
}

type ListProps = {group: string; actions: SuggestedTaskActions; runId: string; historical: boolean}

function TaskList({group,actions,runId,historical}: ListProps) {
  const raw = useTaskValue(group)
  const records = useMemo(()=>readTaskRecords(raw),[raw])
  // A passive subscription only. Walking back through history must not fetch
  // a journal for every answer. A saved title suffices even after a restart.
  const {snapshot} = useCodevalancheAgentRunSteps(historical && !records.length ? null : runId)
  const tasks = useMemo(()=>readSuggestedTasks(snapshot,runId),[snapshot,runId])
  const [expanded,setExpanded] = useState<string | null>(null)
  const activeId = taskStarting(group)
  const busy = actions.disabled || activeId !== undefined
  const rows = tasks.filter(task=>!historical || records.some(r=>r.id===task.id))
  for (const row of records) {
    if (!rows.some(task=>task.id===row.id)) rows.push({id:row.id,title:row.title,sentence:""})
  }
  const visible = rows.filter(task=>!records.some(r=>r.id===task.id && r.phase==="dismissed")).slice(0,3)
  if (!visible.length) return null

  async function send(task: SuggestedTask, destination: "here" | "new") {
    if (busy) return
    const attempt = beginTask(group,task,destination === "here")
    if (!attempt) return
    setExpanded(null)
    try {
      // A retry after restart may have only a label. Re-read the structured
      // receipt on that click, never send a prompt from browser storage.
      if (!task.sentence) {
        await loadCodevalancheAgentRunSteps(runId,{runOver:true})
        const fresh = readSuggestedTasks(readCodevalancheAgentRunSteps(runId).snapshot,runId)
          .find(item=>item.id===task.id && item.title===task.title)
        if (!fresh) return attempt.refused()
        task = fresh
      }
      if (!await actions.start(task,destination,attempt)) attempt.refused()
      else if (destination === "here") attempt.startedHere()
      else if (!attempt.linked) attempt.refused()
    } catch { attempt.refused() }
  }

  return <div data-testid="suggested-tasks" className="@container my-2 w-full min-w-0 divide-y divide-[var(--cv-border-subtle)] rounded-cv-panel border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] px-3 text-platform-body">
    {visible.map(task=>{
      const row = records.find(r=>r.id===task.id)
      const phase = activeId === task.id ? "starting" : row?.phase === "starting" ? "refused" : row?.phase
      const started = phase && phase !== "refused"
      const open = expanded === task.id && !started
      return <div key={task.id} data-testid="suggested-task" className="min-w-0 py-2">
        <div className="flex min-w-0 items-center gap-2">
          {started ? <>
            <span aria-hidden className="flex w-[var(--cv-icon)] shrink-0 justify-center"><span className="size-2 rounded-full bg-[var(--cv-accent)]"/></span>
            <bdi className="min-w-0 flex-1 truncate font-medium" title={task.title}>{task.title}</bdi>
            <span role="status" className="max-w-[var(--cv-size-suggested-task-state-max-w)] text-end text-platform-caption text-[var(--cv-fg-secondary)]">
              {phase === "starting" ? t("studio.liveStatus.startingWorkspaceRun") :
                phase === "here" ? t("studio.core.suggestedTaskStartedHere") :
                phase === "done" ? t("studio.steps.status.done") :
                phase === "failed" ? t("studio.steps.status.failed") :
                phase === "stopped" ? t("studio.steps.status.stopped") :
                row && actions.progress(group,row)}
            </span>
            {row?.target ? <Button type="button" size="sm" variant="secondary" data-testid="suggested-task-open"
              onClick={()=>actions.open(row.target!)}>{t("studio.remaining.open")}</Button> : null}
          </> : <>
            <Button type="button" variant="ghost" size="unstyled" data-testid="suggested-task-title"
              className="min-h-[var(--cv-control-md)] min-w-0 flex-1 justify-start gap-2 text-start font-semibold text-[var(--cv-fg)]"
              aria-expanded={open} onClick={()=>{
                if (!open && !task.sentence) void loadCodevalancheAgentRunSteps(runId,{runOver:true})
                setExpanded(open ? null : task.id)
              }}>
              {open ? <ChevronDown aria-hidden className="size-[var(--cv-icon)]"/> : <DisclosureChevron open={false}/>}
              <bdi className="truncate" title={task.title}>{task.title}</bdi>
            </Button>
            {open ? <Button type="button" variant="ghost" size="icon-sm" data-testid="suggested-task-dismiss"
              aria-label={t("studio.core.suggestedTaskDismiss")} onClick={()=>{dismissTask(group,task.id);setExpanded(null)}}>
              <X aria-hidden className="size-[var(--cv-icon)]"/>
            </Button> : phase === "refused" ?
              <Button type="button" size="sm" data-testid="suggested-task-retry" disabled={busy}
                onClick={()=>void send(task,row?.here ? "here" : "new")}>{t("studio.core.tryAgain")}</Button> :
              <Button type="button" size="sm" data-testid="suggested-task-start" disabled={busy}
                onClick={()=>void send(task,"new")}>{t("studio.core.suggestedTaskStart")}</Button>}
          </>}
        </div>
        {phase === "refused" ? <p role="status" className="ps-6 text-platform-caption text-[var(--cv-danger)]">{t("studio.core.suggestedTaskFailed")}</p> : null}
        {open && task.sentence ? <div className="space-y-2 pb-1 ps-6">
          <div dir="auto" data-testid="suggested-task-text" tabIndex={0} className="max-h-[var(--cv-size-wrapped-note-max-h)] overflow-y-auto overscroll-contain [overflow-wrap:anywhere] text-[var(--cv-fg-secondary)]">{task.sentence}</div>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" data-testid="suggested-task-new" disabled={busy}
              onClick={()=>void send(task,"new")}>{t("studio.core.suggestedTaskNew")}</Button>
            <Button type="button" variant="secondary" size="sm" data-testid="suggested-task-here" disabled={busy}
              onClick={()=>void send(task,"here")}>{t("studio.core.suggestedTaskHere")}</Button>
          </div>
        </div> : null}
      </div>
    })}
  </div>
}
