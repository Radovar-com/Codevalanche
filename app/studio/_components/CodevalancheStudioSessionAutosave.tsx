"use client"

import { useEffect, useSyncExternalStore, type ReactNode } from "react"

import { useCodevalancheSessionAutosave } from "./containers/useCodevalancheSessionAutosave"
import { useCodevalancheSessionSnapshotSource } from "./containers/useCodevalancheSessionSnapshotSource"

type SessionAutosaveControl = Pick<ReturnType<typeof useCodevalancheSessionAutosave>, "status" | "retry" | "takeOver">

export type CodevalancheStudioSessionAutosaveView = {
  read(): SessionAutosaveControl | null
  publish(next: SessionAutosaveControl): void
  subscribe(listener: () => void): () => void
}

/** Carries the autosave's status to its indicator without passing through the shell. */
export function createCodevalancheStudioSessionAutosaveView(): CodevalancheStudioSessionAutosaveView {
  let current: SessionAutosaveControl | null = null
  const listeners = new Set<() => void>()
  return {
    read: () => current,
    publish(next) {
      if (current && current.status === next.status && current.retry === next.retry && current.takeOver === next.takeOver) return
      current = next
      for (const listener of listeners) listener()
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

/**
 * Reads the draft and saves the open session, and draws nothing.
 *
 * Both hooks change state on every saved keystroke. Held by the shell, that
 * redrew the whole window, the sidebar included, for each letter typed. Here
 * the same change redraws only this component.
 */
export function CodevalancheStudioSessionAutosave(props: {
  view: CodevalancheStudioSessionAutosaveView
  source: Parameters<typeof useCodevalancheSessionSnapshotSource>[0]
  save: Omit<Parameters<typeof useCodevalancheSessionAutosave>[0], "content">
}) {
  const content = useCodevalancheSessionSnapshotSource(props.source)
  const { status, retry, takeOver } = useCodevalancheSessionAutosave({ ...props.save, content })
  const { view } = props
  useEffect(() => view.publish({ status, retry, takeOver }), [retry, status, takeOver, view])
  return null
}

const nothingSaved = () => null

/** Redraws only what it is given, when the autosave's status changes. */
export function CodevalancheStudioSessionAutosaveStatus({ view, children }: {
  view: CodevalancheStudioSessionAutosaveView
  children: (control: SessionAutosaveControl) => ReactNode
}) {
  const control = useSyncExternalStore(view.subscribe, view.read, nothingSaved)
  return control ? children(control) : null
}
