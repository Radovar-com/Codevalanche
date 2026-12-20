import { useState } from "react"
import type { CodevalancheAgentStudioProjection } from "@/lib/agent/codevalancheAgentStudioProjectionTypes.ts"

type PendingHandoff = Readonly<{ runId: string; needsObservation: boolean }>

export function createAgentChatRunHandoffOwner(onChange: () => void = () => {}) {
  let request = 0
  let admittedRequest = 0
  const pendingByScope = new Map<string, PendingHandoff>()

  return {
    forScope(scope: string) {
      return {
        beginRequest: () => ++request,
        admit(attempt: number, runId: string) {
          if (attempt <= admittedRequest) return null
          admittedRequest = attempt
          const handoff = { runId, needsObservation: false }
          pendingByScope.set(scope, handoff)
          onChange()
          return handoff
        },
        read: () => pendingByScope.get(scope) ?? null,
        observe(handoff: PendingHandoff) {
          if (pendingByScope.get(scope) !== handoff) return
          pendingByScope.set(scope, { ...handoff, needsObservation: true })
          onChange()
        },
        clear(handoff: PendingHandoff) {
          if (pendingByScope.get(scope) !== handoff) return
          pendingByScope.delete(scope)
          onChange()
        },
      }
    },
  }
}

export type AgentChatRunHandoff = ReturnType<ReturnType<typeof createAgentChatRunHandoffOwner>["forScope"]>

export function isOlderAgentChatHandoffProjection(
  next: CodevalancheAgentStudioProjection,
  current: CodevalancheAgentStudioProjection | null | undefined,
): boolean {
  return current?.runId === next.runId && current.nativeSnapshotSeq !== undefined
    && (next.nativeSnapshotSeq ?? -1) < current.nativeSnapshotSeq
}

export function useAgentChatRunHandoff(scope: string) {
  const [, setVersion] = useState(0)
  const [owner] = useState(() => createAgentChatRunHandoffOwner(() => setVersion(version => version + 1)))
  return owner.forScope(scope)
}
