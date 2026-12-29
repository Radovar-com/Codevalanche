import { parseCodevalancheJsonText } from "@/lib/jsonText"
import { readCodevalancheWebStorageItem, resolveCodevalancheWindowWebStorage, writeCodevalancheWebStorageItem } from "@/lib/ui/codevalancheRenamedWebStorage"
import type { SuggestedTask } from "./suggestedTasks"

const prefix = "codevalanche-studio:suggested-task:v1:"
const fallback = new Map<string,string>()
const listeners = new Map<string,Set<() => void>>()
const active = new Map<string,string>()

export function taskGroupKey(scope: string, runId: string) {
  return prefix + JSON.stringify([scope,runId])
}

function changed(event: StorageEvent) {
  if (event.key === null) {
    for (const group of listeners.values()) for (const notify of group) notify()
  } else listeners.get(event.key)?.forEach(notify=>notify())
}

export function subscribeToTasks(key: string, notify: () => void) {
  if (!key) return ()=>{}
  if (!listeners.size) window.addEventListener("storage",changed)
  const group = listeners.get(key) ?? new Set<() => void>()
  group.add(notify)
  listeners.set(key,group)
  return () => {
    group.delete(notify)
    if (!group.size) listeners.delete(key)
    if (!listeners.size) window.removeEventListener("storage",changed)
  }
}

export function readTaskValue(key: string) {
  return fallback.get(key) ?? readCodevalancheWebStorageItem(resolveCodevalancheWindowWebStorage,key)
}

function write(key: string, value: string) {
  if (writeCodevalancheWebStorageItem(resolveCodevalancheWindowWebStorage,key,value)) fallback.delete(key)
  else fallback.set(key,value)
  listeners.get(key)?.forEach(notify=>notify())
}

export function taskChatKey(scope: string) {
  return prefix + scope
}

const phases = ["dismissed","starting","admitting","refused","here","sent","done","failed","stopped"] as const
export type StartedSuggestion = {
  id: string
  title: string
  phase: typeof phases[number]
  here: boolean
  target?: string
  admissionKey?: string
  runId?: string
}

function validRecord(row: unknown): row is StartedSuggestion {
  if (!row || typeof row !== "object") return false
  const r = row as Partial<StartedSuggestion>
  return typeof r.id === "string" && typeof r.title === "string" && r.title.length <= 108
    && typeof r.here === "boolean" && !!r.phase && phases.includes(r.phase)
    && [r.target,r.admissionKey,r.runId].every(value=>value === undefined || typeof value === "string" && !!value.trim())
}

export function readTaskRecords(value: string | null): StartedSuggestion[] {
  if (!value) return []
  try {
    const rows = parseCodevalancheJsonText(value)
    if (!Array.isArray(rows)) return []
    return rows.filter(validRecord).slice(0,3).map((row: StartedSuggestion) => row.phase === "admitting" ? {...row,phase:"sent"} : row)
  } catch { return [] }
}

function persist(key: string, row: StartedSuggestion) {
  const rows = readTaskRecords(readTaskValue(key))
  const index = rows.findIndex(item => item.id === row.id)
  if (index < 0) rows.push(row)
  else rows[index] = row
  write(key,JSON.stringify(rows))
}

// Storage carries display facts and identifiers only. No prompt, permission,
// authority ticket or queued command can be replayed by opening the window.
export function dismissTask(key: string, id: string) {
  persist(key,{id,title:"",phase:"dismissed",here:false})
}

export function updateTaskRun(key: string, row: StartedSuggestion, runId: string, phase: StartedSuggestion["phase"]) {
  const latest = readTaskRecords(readTaskValue(key)).find(item=>item.id === row.id)
  if (latest?.phase !== "sent" || latest.admissionKey !== row.admissionKey || latest.target !== row.target
    || (latest.runId && latest.runId !== runId) || (latest.runId === runId && latest.phase === phase)) return
  persist(key,{...latest,runId,phase})
}

export function taskStarting(key: string) {
  return active.get(key)
}

export function beginTask(key: string, task: SuggestedTask, here: boolean) {
  const previous = readTaskRecords(readTaskValue(key)).find(row=>row.id === task.id)
  if (active.has(key) || (previous && previous.phase !== "refused" && previous.phase !== "starting")) return null
  active.set(key,task.id)
  const base = {id:task.id,title:task.title,here}
  let row: StartedSuggestion = {...base,phase:"starting"}
  persist(key,row)
  let finished = false
  function finish(next: StartedSuggestion) {
    if (finished) return
    finished = true
    active.delete(key)
    persist(key,next)
  }
  return {
    link(target: string) {
      row = {...row,target}
      persist(key,row)
    },
    get linked() { return !!row.target },
    submitting(admissionKey: string) {
      if (here) return
      // If the app exits during admission, recover by the exact key, never resend.
      row = {...row,admissionKey,phase:"admitting"}
      persist(key,row)
    },
    sent(admissionKey: string) { finish({...row,admissionKey,phase:"sent"}) },
    startedHere(admissionKey?: string) { finish({...base,admissionKey,phase:"here"}) },
    observe(admissionKey: string, runId: string | null) {
      const current = readTaskRecords(readTaskValue(key)).find(item=>item.id === base.id)
      if (!current || current.admissionKey !== admissionKey || current.runId
        || (current.phase !== "sent" && current.phase !== "here")) return
      if (!runId) persist(key,{...base,phase:"refused"})
      else if (!here) updateTaskRun(key,current,runId,"sent")
    },
    refused() { finish({...base,phase:"refused"}) },
  }
}
export type TaskAttempt = NonNullable<ReturnType<typeof beginTask>>

export function markTaskChat(scope: string, started = true) {
  write(taskChatKey(scope),started ? "1" : "0")
}
