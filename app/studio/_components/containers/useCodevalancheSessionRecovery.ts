"use client"

import { codevalancheRouteFetchWithin } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

import {
  createCodevalancheSessionRecoveryState,
  reduceCodevalancheSessionRecovery,
  type CodevalancheSessionRecoveryEvent,
  type CodevalancheSessionRecoveryState,
} from "@/lib/codevalanche/recovery/sessionRecoveryStateMachine.ts"
import { buildCodevalancheSessionRecoveryNotice } from "@/lib/codevalanche/recovery/sessionRecoveryViewModel.ts"
import type { CodevalancheRecoveryActionId } from "@/lib/codevalanche/recovery/interruptedRunReport.ts"
import { normalizeCodevalancheRunStopOutcomeForInventory } from "@/lib/codevalanche/recovery/runStopInventoryScope.ts"
import { onCodevalancheRecoveryAnswered, requestCodevalancheConversationRecoveryContinue } from "./codevalancheRecoveryContinueBridge.ts"
import { isCodevalancheRecoveryNoticeDismissed, rememberCodevalancheRecoveryNoticeDismissed } from "./codevalancheRecoveryNoticeDismissed.ts"
import { keepRecoveredSessionDraft } from "./studioRecoveredSessionDraft.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends
// (reads 1 min, changes such as an upload or a save 5 min).
const requestRouteWithin = codevalancheRouteFetchWithin()

const RECOVERY_ENDPOINT = codevalancheRoutePath("/api/codevalanche-desktop/session-recovery")

/**
 * Drives the recovery state machine from the durable endpoints.
 *
 * Two things this hook is careful about.
 *
 * The resume token is minted ONCE per mounted recovery, not per click. That is
 * what makes a double click idempotent end to end: both requests carry the same
 * token, the ledger claims it once, and the second returns the first's outcome
 * instead of resuming twice.
 *
 * Continue names the run the notice shows. Autosave may have moved the durable
 * record to another conversation's run since the read; the server then refuses
 * instead of continuing that one, and the re-read below shows what it holds now.
 *
 * The report is re-read after every action rather than patched locally. An
 * action changes what is true about the run, and guessing the new truth in the
 * client is how a surface ends up offering Continue on a run it just stopped.
 */
/** How long a failed recovery read waits before it is asked again (the last repeats). */
const CODEVALANCHE_SESSION_RECOVERY_READ_RETRIES = 4

export function useCodevalancheSessionRecovery(options: { enabled?: boolean; retryDelayMs?: number; retries?: number } = {}) {
  const enabled = options.enabled ?? true
  // The delays are constants in the app (2 s, 8 s, 30 s, then every 2 minutes); a test passes
  // one short delay for every try and how many tries a pending answer gets.
  const retries = options.retries ?? CODEVALANCHE_SESSION_RECOVERY_READ_RETRIES
  const [state, setState] = useState<CodevalancheSessionRecoveryState>(createCodevalancheSessionRecoveryState)
  // Autosave must not write before recovery has read. Writing first would
  // overwrite the record it was about to inspect.
  const [hasRead, setHasRead] = useState(false)
  const mounted = useRef(true)

  // One token for the lifetime of this recovery. Re-minting per click would
  // make every click a distinct action, which is exactly the duplication the
  // ledger exists to prevent.
  const resumeToken = useMemo(
    () =>
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? `resume_${crypto.randomUUID()}`
        : `resume_${Date.now()}`,
    [],
  )

  const dispatch = useCallback((event: CodevalancheSessionRecoveryEvent) => {
    if (!mounted.current) return
    setState((current) => reduceCodevalancheSessionRecovery(current, event))
  }, [])

  /** `settled` once the read answered and the run's disposition is definite. */
  const read = useCallback(async (): Promise<"failed" | "pending" | "settled"> => {
    try {
      const response = await requestRouteWithin(RECOVERY_ENDPOINT, { method: "GET", cache: "no-store" })
      const body = await response.json()
      if (!body?.ok) {
        // A read that failed is not an empty session. Leaving the machine in
        // `inspecting` keeps the surface silent rather than announcing that
        // there is nothing to recover when we simply could not look.
        return "failed"
      }
      if (!body.configured) {
        dispatch({ type: "snapshot_loaded", load: { state: "empty" } })
        keepRecoveredSessionDraft(null)
        if (mounted.current) setHasRead(true)
        return "settled"
      }
      dispatch({ type: "snapshot_loaded", load: body.load })
      // Before saving may start: this page's first save would write its own box over these words.
      keepRecoveredSessionDraft(body.load?.snapshot ?? null)
      dispatch({ type: "report_ready", report: body.plan.run })
      const run = body.load?.snapshot?.run?.runId
      if (typeof run === "string" && isCodevalancheRecoveryNoticeDismissed(run)) dispatch({ type: "dismissed" })
      // Saving may start now: the record was read (ui-1141 save fix).
      if (mounted.current) setHasRead(true)
      const disposition = body.plan?.run?.disposition
      return disposition === "pending" || disposition === "unknown" ? "pending" : "settled"
    } catch {
      // Same reasoning: silence beats a false all-clear.
      return "failed"
    }
  }, [dispatch])
  const refresh = useCallback(async (): Promise<boolean> => (await read()) !== "failed", [read])

  useEffect(() => {
    mounted.current = true
    // ui-1141 (9 Nov 2026): saving waits for this read (it guards an
    // interrupted run's pointer), so a read that failed once used to leave the
    // whole session unsaved, and every restart reopened an old view. A failed
    // read is now asked again, quietly, until it answers.
    //
    // A read that answers `pending` (the run or its liveness is not readable
    // yet: the lifecycle host is composed late) shows nothing and is asked
    // again on the same backoff; only a definite answer decides. If it is
    // still pending once the backoff runs out, the run is treated as stopped
    // and nothing is said.
    let timer: ReturnType<typeof setTimeout> | undefined
    let attempt = 0
    const ask = async () => {
      const answer = await read()
      if (answer === "settled" || !mounted.current) return
      if (answer === "pending" && attempt >= retries) return
      timer = setTimeout(() => void ask(), options.retryDelayMs ?? (attempt === 0 ? 2_000 : attempt === 1 ? 8_000 : attempt === 2 ? 30_000 : 120_000))
      attempt += 1
    }
    if (enabled) void ask()
    return () => {
      mounted.current = false
      if (timer) clearTimeout(timer)
    }
  }, [enabled, read, retries, options.retryDelayMs])

  const runAction = useCallback(
    async (action: CodevalancheRecoveryActionId) => {
      dispatch({ type: "action_requested", action })
      if (action === "review_changes") return

      // The conversation that shows this run continues it itself, so the view follows the new run.
      const shownRunId = action === "continue_safely" ? state.snapshot?.run?.runId ?? null : null
      const carried = shownRunId ? requestCodevalancheConversationRecoveryContinue(shownRunId) : null
      if (carried) {
        const started = await carried
        dispatch({ type: "resume_settled", result: started ? { state: "performed" } : { state: "failed", reason: "resume_failed" } })
        await refresh()
        return
      }
      const endpoint = action === "continue_safely" ? `${RECOVERY_ENDPOINT}/continue` : `${RECOVERY_ENDPOINT}/end-run`
      try {
        const response = await requestRouteWithin(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(action === "continue_safely" ? { resumeToken, runId: shownRunId } : {}),
        })
        const body = await response.json()
        if (action === "continue_safely") {
          dispatch({
            type: "resume_settled",
            result: body?.ok
              ? body.state === "uncertain"
                ? { state: "uncertain", claimedAt: body.claimedAt }
                : { state: body.state }
              : { state: "failed", reason: String(body?.error ?? "resume_failed") },
          })
        } else {
          dispatch({
            type: "stop_settled",
            outcome: body?.ok
              ? normalizeCodevalancheRunStopOutcomeForInventory(body.outcome, body.inventoryScope ?? null)
              : { state: "stop_failed", reason: String(body?.error ?? "stop_failed"), survivors: [] },
          })
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        if (action === "continue_safely") {
          dispatch({ type: "resume_settled", result: { state: "failed", reason } })
        } else {
          dispatch({ type: "stop_settled", outcome: { state: "stop_failed", reason, survivors: [] } })
        }
      }
      // Re-read rather than patch: the action changed what is true about the
      // run, and the durable log is where that truth lives.
      await refresh()
    },
    [dispatch, refresh, resumeToken, state.snapshot?.run?.runId],
  )

  const askedRunId = state.snapshot?.run?.runId ?? null
  const dismiss = useCallback(() => {
    if (askedRunId) rememberCodevalancheRecoveryNoticeDismissed(askedRunId)
    dispatch({ type: "dismissed" })
  }, [askedRunId, dispatch])
  useEffect(() => onCodevalancheRecoveryAnswered((runId) => { if (runId === askedRunId) dismiss() }), [askedRunId, dismiss])
  const closeReview = useCallback(() => dispatch({ type: "review_closed" }), [dispatch])

  return {
    state,
    /** False until the durable record has been read at least once. */
    hasRead,
    /** The run pointer the record held when this window started, if any. */
    recoveredRun: state.snapshot?.run ?? null,
    /** Null until the report arrives; never guessed. */
    disposition: state.report?.disposition ?? null,
    /** The one-line notice the conversation shows; hidden unless a run was cut. */
    notice: buildCodevalancheSessionRecoveryNotice(state),
    runAction,
    dismiss,
    closeReview,
    refresh,
  }
}
