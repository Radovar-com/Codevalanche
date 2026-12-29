"use client"

/**
 * The shared restart gate, as a hook every restart surface uses (L2-E).
 *
 * `confirm(reason)` reads the Running truth, and — only when something would
 * be stopped, or for a healthy-service restart, which is always asked about —
 * puts ONE plain question in front of the person and resolves with their
 * answer. With nothing running it resolves `clear` at once and shows nothing,
 * so the restart goes ahead exactly as before. The rule and the words live in
 * `codevalancheStudioRestartGateModel.ts` as Studio locale keys (all 17
 * languages); this file owns the dialog state and draws the words in the
 * person's language. `describeRefusal` is the same for a refused restart: a
 * plain sentence, never the refusal code.
 *
 * The normal gate uses ConfirmDialog. When Mix owns a native dialog, the
 * same quit decision is presented in the top layer alongside the Mix risk.
 *
 * Callers render `dialog` somewhere in their tree; each surface holds its own
 * instance, and all of them ask the same question from the same rule.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"

import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { CodevalancheStudioMixQuit } from "./CodevalancheStudioMixQuit"
import { readStudioMixProtection } from "./codevalancheStudioMixProtection.ts"
import {
  translateCodevalancheStudio as studioT,
  type CodevalancheStudioMessage,
} from "@/lib/localization/codevalancheStudioLocalization"
import {
  CODEVALANCHE_QUIT_GATE_READ_TIMEOUT_MS,
  describeCodevalancheRestartRefusal,
  readCodevalancheRunsARestartWouldStop,
  runCodevalancheRestartGate,
  runCodevalancheRestartWithIntent,
  type CodevalancheRestartConfirmationCopy,
  type CodevalancheRestartGateReason,
  type CodevalancheRestartGateVerdict,
  type CodevalancheRestartIntentReason,
  type CodevalancheRestartOperation,
} from "./codevalancheStudioRestartGateModel.ts"

export type CodevalancheRestartGate = {
  /**
   * Lot E — E5 (Q87): `onAsk` runs just before the question appears (the quit
   * gate tells the shell to bring the window forward).
   */
  confirm: (
    reason: CodevalancheRestartGateReason,
    options?: { readonly onAsk?: () => void },
  ) => Promise<CodevalancheRestartGateVerdict>
  /**
   * H104: runs the restart the person confirmed with that decision recorded
   * first, so the runs it stops come back interrupted (with Continue / Verify
   * / Repeat / Stop), not failed. `refused` says whether the answer means the
   * restart did not happen; the record is then taken back.
   */
  restartWithIntent: <T>(input: {
    verdict: CodevalancheRestartGateVerdict
    kind: CodevalancheRestartIntentReason
    restart: () => Promise<T>
    refused: (answer: T) => boolean
  }) => Promise<T>
  dialog: ReactNode
  /**
   * A refused restart in the person's language, as a plain sentence (round
   * 2). The refusal CODE never reaches the screen.
   */
  describeRefusal: (error: string, operation: CodevalancheRestartOperation) => string
}

function say(message: CodevalancheStudioMessage | undefined): string {
  return message ? studioT(message.key, message.values) : ""
}

function describeRefusal(error: string, operation: CodevalancheRestartOperation): string {
  return say(describeCodevalancheRestartRefusal(error, operation))
}

export function useCodevalancheRestartGate(): CodevalancheRestartGate {
  const [question, setQuestion] = useState<CodevalancheRestartConfirmationCopy | null>(null)
  const [mix, setMix] = useState<ReturnType<typeof readStudioMixProtection>>(null)
  const answerRef = useRef<((confirmed: boolean) => void) | null>(null)
  const mountedRef = useRef(false)
  const generationRef = useRef(0)

  const settle = useCallback((confirmed: boolean) => {
    const answer = answerRef.current
    answerRef.current = null
    setQuestion(null)
    setMix(null)
    answer?.(confirmed)
  }, [])

  // A surface that goes away while its question is open has been answered
  // "Not now": nothing restarts behind a dialog nobody can see any more.
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      generationRef.current += 1
      const answer = answerRef.current
      answerRef.current = null
      answer?.(false)
    }
  }, [])

  const confirm = useCallback(
    async (reason: CodevalancheRestartGateReason, options?: { readonly onAsk?: () => void }): Promise<CodevalancheRestartGateVerdict> => {
      const generation = generationRef.current
      const current = () => mountedRef.current && generationRef.current === generation
      if (!current()) return "declined"
      const ask = (copy: CodevalancheRestartConfirmationCopy | null) => new Promise<boolean>((resolve) => {
        if (!current()) return resolve(false)
        const protection = reason === "quit" ? readStudioMixProtection() : null
        if (!copy && !protection?.text) return resolve(true)
        // One question at a time: an older one still open is answered "Not now".
        answerRef.current?.(false)
        answerRef.current = confirmed => resolve(confirmed && (protection?.current() ?? true))
        options?.onAsk?.()
        setMix(protection)
        setQuestion(copy)
      })
      const verdict = await runCodevalancheRestartGate({
        reason,
        // Lot E — E5 (Q87): quitting waits at most 3 s for the answer, then asks "could not check".
        read: () => reason === "quit"
          ? readCodevalancheRunsARestartWouldStop({ timeoutMs: CODEVALANCHE_QUIT_GATE_READ_TIMEOUT_MS })
          : readCodevalancheRunsARestartWouldStop(),
        ask,
      })
      if (reason === "quit" && verdict === "clear" && !await ask(null)) return "declined"
      return current() ? verdict : "declined"
    },
    [],
  )

  const dialog = mix ? (
    <CodevalancheStudioMixQuit risk={mix.text} tasks={question ? question.body.map(say).join(" ") : ""} answer={settle} />
  ) : (
    <ConfirmDialog
      open={question !== null}
      onOpenChange={(open) => {
        if (!open) settle(false)
      }}
      title={say(question?.title)}
      description={question ? question.body.map(say).join(" ") : undefined}
      confirmLabel={say(question?.confirmLabel)}
      cancelLabel={question ? say(question.cancelLabel) : undefined}
      destructive={question?.destructive ?? true}
      isPending={false}
      onConfirm={() => settle(true)}
      testId="codevalanche-restart-confirmation"
    />
  )

  return { confirm, restartWithIntent: runCodevalancheRestartWithIntent, dialog, describeRefusal }
}
