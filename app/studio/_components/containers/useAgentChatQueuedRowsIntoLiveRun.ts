import { useEffect, useRef } from "react"
import type { StudioQueuedSteerAnswer } from "./agentChatQueueAuthorityClient"
import { resolveAgentChatAnnotatedTurnDelivery, resolveAgentChatFailedRunHeldMessages, resolveAgentChatHeldRunQueueDelivery } from "./agentChatHeldRunQueueDelivery"
import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage"

/**
 * Queued rows the live run takes by itself (agentChatHeldRunQueueDelivery.ts):
 * #77, rows queued before the run answered go in one by one while it only holds
 * for background work; 1.1.69.4, rows held behind a failed run go to the new
 * live turn (Steer) or wait for its end (Queue); and an annotated message sent
 * with Steer, whose id the returned function takes before it is queued.
 * One attempt per key, never a loop.
 */
export function useAgentChatQueuedRowsIntoLiveRun(input: {
  readonly isRunningAgent: boolean
  readonly runId: string | null | undefined
  readonly backgroundWorkState: string | null | undefined
  readonly followUpBehavior: "steer" | "queue"
  readonly steerSupported: boolean
  readonly filesGoLive: boolean
  readonly runningModelId: string | null | undefined
  readonly queuedPrompts: readonly StudioChatRunPromptDraft[]
  readonly steer: (promptId: string) => Promise<StudioQueuedSteerAnswer["status"] | null>
  readonly resume: () => Promise<unknown>
}): (promptId: string) => void {
  const attemptsRef = useRef(new Set<string>())
  const held = resolveAgentChatHeldRunQueueDelivery({ ...input, attempted: attemptsRef.current })
  const failed = resolveAgentChatFailedRunHeldMessages({ ...input, attempted: attemptsRef.current })
  const askedRef = useRef(new Set<string>())
  const annotated = resolveAgentChatAnnotatedTurnDelivery({ ...input, asked: askedRef.current })
  const resume = () => { void input.resume().catch(() => false) }
  useEffect(() => { if (!held) return; attemptsRef.current.add(held.key); void input.steer(held.promptId) }, [held?.key])
  useEffect(() => {
    if (!failed) return
    attemptsRef.current.add(failed.key)
    if (failed.kind === "resume") return resume()
    // A Steer the live turn refused leaves the row held: it then waits for the turn's end instead.
    void input.steer(failed.promptId).then((status) => { if (status === "refused" || status === "unavailable") resume() })
  }, [failed?.key])
  useEffect(() => { if (annotated && askedRef.current.delete(annotated)) void input.steer(annotated) }, [annotated])
  return (promptId) => { askedRef.current.add(promptId) }
}
