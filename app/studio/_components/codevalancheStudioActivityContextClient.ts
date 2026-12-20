import type { ActivityContextSnapshot } from "../../../lib/generated/contracts/activity-context/index.ts"

type ClientRecap = Omit<ActivityContextSnapshot["recap"], "status" | "text" | "sourceMessageId"> & (
  | Readonly<{ status: "empty"; text: ""; sourceMessageId: null }>
  | Readonly<{ status: "ready"; text: string; sourceMessageId: string }>
)

type ClientMarker = Omit<ActivityContextSnapshot["markers"][number], "style" | "color"> & Readonly<{
  style: "highlight" | "underline"
  color: "yellow" | "green" | "blue" | "purple" | "red"
}>

export type CodevalancheStudioActivityContextClientSnapshot = Omit<ActivityContextSnapshot, "recap" | "markers"> & Readonly<{
  recap: ClientRecap
  markers: readonly ClientMarker[]
}>

export type CodevalancheStudioActivityContextMutation =
  | Readonly<{ kind: "set_project_instructions"; text: string }>
  | Readonly<{ kind: "set_notes"; text: string }>
  | Readonly<{ kind: "refresh_recap" }>
  | Readonly<{ kind: "pin_message"; messageId: string }>
  | Readonly<{ kind: "update_pin"; pinId: string; label?: string; done?: boolean }>
  | Readonly<{ kind: "unpin_message"; pinId: string }>
  | Readonly<{
      kind: "create_marker"
      markerId?: string
      messageId: string
      startOffset: number
      endOffset: number
      style: "highlight" | "underline"
      color: "yellow" | "green" | "blue" | "purple" | "red"
    }>
  | Readonly<{ kind: "update_marker"; markerId: string; label?: string; done?: boolean }>
  | Readonly<{ kind: "delete_marker"; markerId: string }>

export function projectCodevalancheStudioActivityContextMutation(
  snapshot: CodevalancheStudioActivityContextClientSnapshot,
  mutation: CodevalancheStudioActivityContextMutation,
): CodevalancheStudioActivityContextClientSnapshot {
  if (mutation.kind === "set_project_instructions") {
    return Object.freeze({ ...snapshot, projectInstructions: mutation.text })
  }
  if (mutation.kind === "set_notes") {
    return Object.freeze({ ...snapshot, notes: mutation.text })
  }
  if (mutation.kind === "update_pin") {
    return Object.freeze({
      ...snapshot,
      pinnedMessages: Object.freeze(snapshot.pinnedMessages.map((pin) => pin.id !== mutation.pinId
        ? pin
        : Object.freeze({
            ...pin,
            ...(mutation.label === undefined ? {} : { label: mutation.label }),
            ...(mutation.done === undefined ? {} : { done: mutation.done }),
          }))),
    })
  }
  if (mutation.kind === "unpin_message") {
    return Object.freeze({
      ...snapshot,
      pinnedMessages: Object.freeze(snapshot.pinnedMessages.filter((pin) => pin.id !== mutation.pinId)),
    })
  }
  if (mutation.kind === "update_marker") {
    return Object.freeze({
      ...snapshot,
      markers: Object.freeze(snapshot.markers.map((marker) => marker.id !== mutation.markerId
        ? marker
        : Object.freeze({
            ...marker,
            ...(mutation.label === undefined ? {} : { label: mutation.label }),
            ...(mutation.done === undefined ? {} : { done: mutation.done }),
          }))),
    })
  }
  if (mutation.kind === "delete_marker") {
    return Object.freeze({
      ...snapshot,
      markers: Object.freeze(snapshot.markers.filter((marker) => marker.id !== mutation.markerId)),
    })
  }
  return snapshot
}

export type CodevalancheStudioActivityContextClientState = Readonly<{
  snapshot: CodevalancheStudioActivityContextClientSnapshot
  rollbackSnapshot: CodevalancheStudioActivityContextClientSnapshot | null
  pendingRequestId: number | null
  error: string | null
}>

export type CodevalancheStudioActivityContextClientAction =
  | Readonly<{
      type: "mutation/begin"
      requestId: number
      optimistic: CodevalancheStudioActivityContextClientSnapshot
    }>
  | Readonly<{
      type: "mutation/resolved"
      requestId: number
      snapshot: CodevalancheStudioActivityContextClientSnapshot
    }>
  | Readonly<{
      type: "mutation/rejected"
      requestId: number
      error: string
    }>
  | Readonly<{
      type: "remote/adopt"
      snapshot: CodevalancheStudioActivityContextClientSnapshot
    }>

export function createCodevalancheStudioActivityContextClientState(
  snapshot: CodevalancheStudioActivityContextClientSnapshot,
): CodevalancheStudioActivityContextClientState {
  return Object.freeze({ snapshot, rollbackSnapshot: null, pendingRequestId: null, error: null })
}

export function reduceCodevalancheStudioActivityContextClientState(
  state: CodevalancheStudioActivityContextClientState,
  action: CodevalancheStudioActivityContextClientAction,
): CodevalancheStudioActivityContextClientState {
  if (action.type === "mutation/begin") {
    return Object.freeze({
      snapshot: action.optimistic,
      rollbackSnapshot: state.rollbackSnapshot ?? state.snapshot,
      pendingRequestId: action.requestId,
      error: null,
    })
  }
  if (action.type === "remote/adopt") {
    if (state.pendingRequestId !== null || action.snapshot.revision < state.snapshot.revision) return state
    return createCodevalancheStudioActivityContextClientState(action.snapshot)
  }
  if (action.requestId !== state.pendingRequestId) return state
  if (action.type === "mutation/resolved") {
    return createCodevalancheStudioActivityContextClientState(action.snapshot)
  }
  return Object.freeze({
    snapshot: state.rollbackSnapshot ?? state.snapshot,
    rollbackSnapshot: null,
    pendingRequestId: null,
    error: action.error,
  })
}
