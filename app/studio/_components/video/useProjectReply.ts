import { useEffect, useState } from "react"
import { requestCodevalancheRoute } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { readConversationHistoryResponse } from "../../../../lib/generated/contracts/workspace-routes/conversation-report.ts"
import { buildWorkspaceConversationApiPath } from "../codevalancheStudioConversationData.ts"
import { scheduleCancellableBrowserTimeout } from "../../../../lib/ui/browserTimer.ts"
import { subscribeAgentChatRunBoundary } from "../containers/agentChatRunBoundarySignal.ts"
import { projectFields } from "./desktopProjects.ts"
import { completedMixTurn, type MixProjectPort } from "./modelChoice.ts"

type AwaitedReply = { text: string, previous?: string }
type MixReply = NonNullable<MixProjectPort["latest"]>

function matches(turn: MixReply | undefined, request: AwaitedReply) {
  return turn && turn.id !== request.previous &&
    (turn.question === request.text || turn.question.endsWith("\n\n" + request.text))
}

// Live chat may finish without replacing the pane's initial report. Read the
// authoritative pair on settlement, only while this editor awaits a proposal.
export function useProjectReply(project: MixProjectPort | null, request: AwaitedReply | null) {
  const scope = project?.scope
  const projected = project?.latest
  const [found, setFound] = useState<{ scope: string, request: AwaitedReply, turn: MixReply }>()
  const recovered = found && found.scope === scope && found.request === request ? found.turn : undefined
  const answer = request && matches(projected, request) ? projected : recovered
  useEffect(() => {
    if (!scope || !request || answer) return
    let fields
    try { fields = projectFields(scope) } catch { return }
    const [, , workspaceId, , conversationId] = fields
    const target = { workspaceId, conversationId }
    const path = buildWorkspaceConversationApiPath(workspaceId, conversationId) + "/report"
    let cancelRead: (() => void) | undefined
    const detach = subscribeAgentChatRunBoundary(workspaceId + ":" + conversationId, ({ runId, settled }) => {
      cancelRead?.()
      if (!settled || !runId || runId === request.previous) return
      const controller = new AbortController()
      const { signal } = controller
      let retry: (() => void) | undefined
      cancelRead = () => { controller.abort(); retry?.() }
      const read = async (again: boolean) => {
        try {
          const response = await requestCodevalancheRoute(path, { cache: "no-store", credentials: "same-origin", signal })
          const payload = readConversationHistoryResponse(response.ok, await response.json(), target, "worker")
          if (signal.aborted || !payload.ok || payload.damaged) return
          const turn = completedMixTurn(payload.report.entries)
          if (turn?.id === runId) {
            if (matches(turn, request)) setFound({ scope, request, turn })
            return
          }
          // The end of the stream can precede the persisted assistant row.
          if (again) retry = scheduleCancellableBrowserTimeout(() => void read(false), 800)
        } catch (error) {
          // The original chat projection can still arrive.
          // eslint-disable-next-line no-console -- the raw cause stays in the log; the page goes on without it
          if (!signal.aborted) console.debug("[mix] project-reply", error)
        }
      }
      void read(true)
    })
    return () => { detach(); cancelRead?.() }
  }, [scope, request, answer])
  return answer ?? projected
}
