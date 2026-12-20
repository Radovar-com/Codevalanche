/**
 * When the bar shows the Simulator and when an agent's use opens it. Kept free
 * of React and of value imports so the rules are tested on their own.
 */
import type { AndroidDeviceStatus } from "@/lib/android/codevalancheAndroidContracts.ts"

/** How often the bar asks the device's owner (Rust) whether the Simulator is relevant. */
export const CODEVALANCHE_ANDROID_PRESENCE_POLL_MS = 5000
/** How long the agent mark stays on the button after the agent's last action. */
export const CODEVALANCHE_ANDROID_AGENT_MARK_MS = 15000

export type CodevalancheAndroidPresenceStatus = Pick<AndroidDeviceStatus, "phase" | "mobileProject" | "agentSeq">

/**
 * Owner, 8 Nov 2026: the Simulator button shows only when the folder is a
 * native mobile project, or this conversation's device runs or an agent used it.
 */
export function isCodevalancheAndroidPresent(status: CodevalancheAndroidPresenceStatus | null): boolean {
  if (!status) return false
  return status.mobileProject === true || status.phase === "running" || (status.agentSeq ?? 0) > 0
}

/**
 * Whether the agent acted since the last read: the pane opens by itself. The
 * first read of a conversation (`previous` null) only learns the count; an old
 * use never reopens a pane the person closed.
 */
export function didCodevalancheAndroidAgentAct(previous: number | null, next: number | undefined): boolean {
  return previous !== null && (next ?? 0) > previous
}

type StatusObserver = (status: CodevalancheAndroidPresenceStatus | null) => void
type AndroidStatusChannel = {
  stream: { status: CodevalancheAndroidPresenceStatus | null } | null
  listeners: Set<StatusObserver>
}

const statusScopes = new Map<string, AndroidStatusChannel>()

function statusScope(url: string): AndroidStatusChannel {
  const existing = statusScopes.get(url)
  if (existing) return existing
  const scope: AndroidStatusChannel = { stream: null, listeners: new Set() }
  statusScopes.set(url, scope)
  return scope
}

function releaseStatusScope(url: string, scope: AndroidStatusChannel) {
  if (statusScopes.get(url) === scope && !scope.stream && !scope.listeners.size) statusScopes.delete(url)
}

export function observeCodevalancheAndroidStatusStream(url: string, listener: StatusObserver): () => void {
  const scope = statusScope(url)
  scope.listeners.add(listener)
  listener(scope.stream?.status ?? null)
  return () => {
    scope.listeners.delete(listener)
    releaseStatusScope(url, scope)
  }
}

/** A replaced or closed device stream cannot publish to the current conversation. */
export function beginCodevalancheAndroidStatusStream(url: string) {
  const scope = statusScope(url)
  const stream: NonNullable<AndroidStatusChannel["stream"]> = { status: null }
  const announce = (status: CodevalancheAndroidPresenceStatus | null) => {
    for (const listener of scope.listeners) listener(status)
  }
  const replacesStatus = !!scope.stream?.status
  scope.stream = stream
  if (replacesStatus) announce(null)
  return {
    publish(status: CodevalancheAndroidPresenceStatus | null) {
      if (scope.stream !== stream) return
      stream.status = status
      announce(status)
    },
    close() {
      if (scope.stream !== stream) return
      scope.stream = null
      if (stream.status) announce(null)
      releaseStatusScope(url, scope)
    },
  }
}
