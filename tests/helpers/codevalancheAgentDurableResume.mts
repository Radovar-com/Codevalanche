import type { CodevalancheAgentRunState } from "../../lib/agent/codevalancheAgentPlatformKernel.ts"
import {
  createJsonlCodevalancheAgentEventStore,
  readCodevalancheAgentDurableEvents,
} from "../../lib/agent/codevalancheAgentDurableEventLog.ts"
import { assertCodevalancheAgentEventLogVerificationAllowsMutation } from "../../lib/agent/codevalancheAgentDurableEventLogVerification.ts"
import {
  createCodevalancheAgentRunOwner,
  type CodevalancheAgentProviderExecutor,
} from "../../lib/agent/codevalancheAgentRunOwner.ts"

/**
 * Test-only composition: resume a run straight from its durable event log,
 * refusing first if the log's verification does not allow mutation.
 *
 * It lived in lib/agent/codevalancheAgentDurableRunResume.ts, but no product
 * code called it (the product resumes through the run owner directly), so it
 * moved next to the only tests that exercise it.
 */
export type CodevalancheAgentDurableRunResumeSummary = {
  runId: string
  eventCount: number
  state: CodevalancheAgentRunState
}

export function resumeCodevalancheAgentRunFromDurableEventLog(input: {
  rootDir: string
  runId: string
  providers: Record<string, CodevalancheAgentProviderExecutor>
  now: () => string
  newId: (prefix: string) => string
}): CodevalancheAgentDurableRunResumeSummary {
  const snapshot = readCodevalancheAgentDurableEvents(input.rootDir, input.runId)
  if (snapshot.events.length === 0) throw new Error("run_not_found")
  assertCodevalancheAgentEventLogVerificationAllowsMutation(snapshot.verification)
  const store = createJsonlCodevalancheAgentEventStore({
    rootDir: input.rootDir,
    createdAt: input.now(),
  })
  const owner = createCodevalancheAgentRunOwner({
    store,
    providers: input.providers,
    now: input.now,
    newId: input.newId,
  })
  const state = owner.resumeRun(input.runId)
  return {
    runId: input.runId,
    eventCount: owner.events().length,
    state,
  }
}
