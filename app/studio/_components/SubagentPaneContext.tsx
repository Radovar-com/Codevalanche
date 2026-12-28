"use client"

import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import type { CodevalancheResponseTimelinePart } from "./codevalancheResponseTimelineModel"
import type { CodevalancheStudioPanesController } from "./useCodevalancheStudioPanes"

export type SubagentPart = Extract<CodevalancheResponseTimelinePart, { kind: "children" }>
export type SubagentRow = { part: SubagentPart; parentEnded?: boolean; opener: HTMLButtonElement }
type SentSubagentMessage = { messageId: string; message: string; beforeStep: number }
export type Correspondence = {
  draft: string
  sent: SentSubagentMessage[]
  delivery?: "pending" | "stopping" | "failed" | "unknown" | "finished"
}

// The timeline may replace a streaming row with a saved one. Resolve the opener
// afresh in that case, and retain the last snapshot if it scrolls out of view.
function createAgentRows() {
  const rows = new Map<HTMLButtonElement, SubagentRow>()
  const listeners = new Set<() => void>()
  const publish = () => listeners.forEach(listener => listener())
  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    put(row: SubagentRow) {
      rows.set(row.opener, row)
      publish()
      return () => { rows.delete(row.opener); publish() }
    },
    current(row: SubagentRow) {
      return rows.get(row.opener) ?? [...rows.values()].find(item => item.part.runId && item.part.runId === row.part.runId) ?? row
    },
    includes(runId?: string | null, childId?: string | null) {
      return !!runId && [...rows.values()].some(({part}) => part.runId === runId &&
        (!childId || part.activities.some(activity => activity.childId === childId)))
    },
  }
}

function createDraftStore() {
  const values = new Map<string, Correspondence>()
  const listeners = new Set<() => void>()
  const empty: Correspondence = { draft: "", sent: [] }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    read: (key: string) => values.get(key) ?? empty,
    update(key: string, value: Partial<Correspondence>) {
      const current = values.get(key) ?? empty
      values.set(key, {...current, ...value})
      listeners.forEach(listener => listener())
    },
  }
}

export type Pane = {
  rows: ReturnType<typeof createAgentRows>
  drafts: ReturnType<typeof createDraftStore>
  scope: string
  selected: SubagentRow | null
  open: (row: SubagentRow) => void
  close: () => void
}

export const SubagentPaneContext = createContext<Pane | null>(null)
const idle = () => () => {}

export function useSubagentPaneAvailable(runId?: string | null, childId?: string | null) {
  const rows = useContext(SubagentPaneContext)?.rows
  return useSyncExternalStore(rows?.subscribe ?? idle, () => rows?.includes(runId, childId) ?? false, () => false)
}

export function SubagentPaneProvider({ panes, scope, children }: {
  panes: CodevalancheStudioPanesController
  scope: string
  children: ReactNode
}) {
  const rows = useMemo(createAgentRows, [scope])
  const [drafts] = useState(createDraftStore)
  const [choice, setChoice] = useState<{ scope: string; row: SubagentRow } | null>(null)
  const selected = choice?.scope === scope ? choice.row : null
  const wasOpen = useRef(false)
  const visible = panes.openKinds.includes("tasks")
  const { close, open } = panes
  useLayoutEffect(() => {
    // The reserved tasks slot has no bar item. Restored layouts never select
    // an agent, nor does switching conversations select another run.
    if (visible && !selected) void close("tasks")
    if (choice && (!selected || (wasOpen.current && !visible))) {
      setChoice(null)
      if (selected) rows.current(selected).opener.focus({ preventScroll: true })
    }
    wasOpen.current = visible
  }, [choice, selected, rows, visible, close])
  const pane = useMemo<Pane>(() => ({
    rows, drafts, selected, scope,
    open(row) {
      setChoice({scope, row})
      open("tasks")
    },
    close() { void close("tasks") },
  }), [scope, rows, selected, drafts, open, close])
  return <SubagentPaneContext.Provider value={pane}>{children}</SubagentPaneContext.Provider>
}
