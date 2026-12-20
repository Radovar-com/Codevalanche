"use client"

/**
 * AgentWorkingMark — WHO is working, not just THAT something is.
 *
 * The live status row drew a Lucide spinner: an anonymous grey circle,
 * identical whichever provider was actually burning tokens, and identical to
 * every other spinner in the app. Two things were missing from it, and they are
 * the two things this component adds:
 *
 *   1. IDENTITY. The run already has a provider, the picker already draws that
 *      provider's mark, and the transcript row is the one place a user looks
 *      while waiting. Drawing the same mark here costs nothing and answers
 *      "which model is this costing me?" at a glance.
 *   2. LIFE. A spinner rotating at a constant rate is the one animation that
 *      keeps going when everything behind it has died — it is what a hung run
 *      looks like too. A motion with a beat, a rest and an aura reads as
 *      breathing rather than as a wheel nobody stopped.
 *
 * The split follows `ProviderIcon` exactly: `provider-brand-identity.ts` says
 * which brand, `ProviderBrandGlyphs.tsx` says what it looks like,
 * `agent-working-motion.ts` says how it moves, and this file says how it
 * BEHAVES on a surface — size, fallback, and the accessibility decision.
 *
 * ACCESSIBILITY: the mark is decorative, always. Every surface that renders it
 * prints the run's status and elapsed time beside it, and `LiveRow` already
 * carries that text; a named icon here would make a screen reader announce the
 * vendor twice. Liveness is announced by the text, never by the motion — which
 * is also why reduced motion can freeze the whole thing without losing meaning.
 *
 * FAIL-CLOSED ON IDENTITY: an unresolvable provider renders the caller's
 * `fallback`, never a guessed mark. Painting the wrong vendor's logo on a
 * running agent is a lie about where the tokens are going, and a plain spinner
 * is the honest answer to "we do not know yet".
 */

import { useState, type ReactNode } from "react"

import { isCodevalancheProviderDriverId, type CodevalancheProviderDriverId } from "../../../lib/ai/providerIdentity.ts"
import { resolveProviderBrand } from "../../../lib/ui/provider-brand-identity.ts"
import {
  AGENT_WORKING_MARK_CLASS,
  AGENT_WORKING_MARK_GLYPH_CLASS,
  AGENT_WORKING_MARK_HALO_CLASS,
  resolveAgentWorkingMotion,
} from "../../../lib/ui/agent-working-motion.ts"
import { ProviderIcon } from "./ProviderIcon.tsx"

/** Matches the spinner it replaces (the scale's 16 px icon), so no row changes height. */
const AGENT_WORKING_MARK_SIZE_CLASS = "size-[var(--cv-icon)]"

export type AgentWorkingMarkProps = {
  readonly provider: CodevalancheProviderDriverId | null | undefined
  /**
   * What to draw when the provider does not resolve to a brand. Callers pass
   * the spinner they were already drawing, which is why adopting this component
   * can never make a row emptier than it was.
   */
  readonly fallback?: ReactNode
  readonly className?: string
  /** Native `title`, for the hover tooltip. Not an accessible name. */
  readonly title?: string
  readonly "data-testid"?: string
}

function joinClassNames(...values: readonly (string | false | null | undefined)[]): string {
  return values.filter((value): value is string => Boolean(value) && value !== "").join(" ")
}

export function AgentWorkingMark({
  provider,
  fallback = null,
  className,
  title,
  "data-testid": dataTestId = "agent-working-mark",
}: AgentWorkingMarkProps) {
  const brand = resolveProviderBrand(provider)
  const motion = resolveAgentWorkingMotion(brand?.id)
  // Both must resolve. A brand with no motion would render a frozen logo, which
  // is worse than the spinner it replaced: a still mark next to "Working…" is
  // what a crashed renderer looks like.
  if (!brand || !motion) return <>{fallback}</>

  return (
    <span
      className={joinClassNames(AGENT_WORKING_MARK_CLASS, AGENT_WORKING_MARK_SIZE_CLASS, className)}
      // The CSS keys on this attribute, not on a per-brand class name: a class
      // assembled per brand is invisible to Tailwind's JIT, and a rule that
      // matches nothing is how an animation quietly stops existing.
      data-codevalanche-agent-mark={brand.id}
      data-agent-working-motion={motion.id}
      data-testid={dataTestId}
      title={title}
      aria-hidden="true"
    >
      <span className={AGENT_WORKING_MARK_HALO_CLASS} />
      <ProviderIcon
        provider={provider}
        className={joinClassNames(AGENT_WORKING_MARK_GLYPH_CLASS, AGENT_WORKING_MARK_SIZE_CLASS)}
      />
    </span>
  )
}

/**
 * The provider the RUN is using, not the one the picker happens to show.
 *
 * The composer stays live during a run — a user can open the model picker and
 * pick something else while the current run is still streaming. Reading the
 * selection directly would repaint the mark to a vendor that is not doing the
 * work, which is the exact class of claim this codebase treats as a defect: the
 * surface would be asserting something the run cannot back.
 *
 * The answer, in order:
 *   1. The run's OWN identity (`runDriverId`, see
 *      `readAgentRunOwnProviderDriverId`) whenever it is known. Once read it is
 *      held for the rest of the run, so a record briefly re-read cannot blank
 *      the mark and the picker can never repaint it.
 *   2. Otherwise the picker AT A RUN START THIS MOUNT SAW: in that instant the
 *      composer of this conversation is what the run is being handed.
 *   3. Otherwise nothing — the caller's spinner.
 *
 * Rung 3 is the owner's 11 Oct 2026 defect (EXE 0.2.9132). The timeline
 * remounts per conversation, and on the render that brings a conversation
 * back the composer still shows what the PREVIOUS conversation had selected
 * (its own selection is restored after the switch). The old latch took THAT as
 * the run's provider at mount and, the run never changing state, held it: a
 * running Claude Opus turn drew the Codex mark. A mount that did not see the
 * run start has no evidence in the picker, so it never latches it.
 *
 * Implemented with the state-adjustment-during-render pattern rather than an
 * effect, so the very first painted frame already shows the right vendor.
 */
export function useLatchedAgentRunProviderDriverId(
  input: AgentRunProviderInput,
): CodevalancheProviderDriverId | null {
  const [latch, setLatch] = useState<AgentRunProviderLatch>(() => initialAgentRunProviderLatch(input))
  const next = nextAgentRunProviderLatch(latch, input)
  if (next !== latch) setLatch(next)
  return next.driverId
}

export type AgentRunProviderInput = {
  /** The run's own identity when known; `null` means "not known yet", never "none". */
  readonly runDriverId: CodevalancheProviderDriverId | null
  /** What the composer shows now — evidence only at a run start this mount saw. */
  readonly selectedDriverId: CodevalancheProviderDriverId | null
  readonly isRunning: boolean
}

type AgentRunProviderLatch = {
  readonly running: boolean
  readonly driverId: CodevalancheProviderDriverId | null
}

/**
 * The run's own identity, from the two places that carry it per conversation:
 * the run's record (the projection's `runProviderDriverId`, which the caller
 * passes only while that record says by itself the run may still act — a
 * finished run's record names the PREVIOUS turn's vendor), then the turn this
 * conversation handed the run (its pending prompt's bound driver), which names
 * it from the first frame of a send, before the record has been read.
 *
 * Both are read as untrusted values: only a canonical driver id is an
 * identity; anything else is "not known", never a guess.
 */
export function readAgentRunOwnProviderDriverId(input: {
  readonly liveRunDriverId: unknown
  readonly pendingTurnDriverId: unknown
}): CodevalancheProviderDriverId | null {
  if (isCodevalancheProviderDriverId(input.liveRunDriverId)) return input.liveRunDriverId
  if (isCodevalancheProviderDriverId(input.pendingTurnDriverId)) return input.pendingTurnDriverId
  return null
}

/**
 * The latch a fresh mount starts from. Idle, it is the picker. Mid-run it is
 * the run's own identity or nothing: this mount did not see the run start, and
 * the picker may still be showing another conversation's choice.
 */
export function initialAgentRunProviderLatch(input: AgentRunProviderInput): AgentRunProviderLatch {
  return input.isRunning
    ? { running: true, driverId: input.runDriverId }
    : { running: false, driverId: input.selectedDriverId }
}

/**
 * The latch itself, as a pure transition — the hook is four lines of React
 * around this. Pure because the interesting behaviour is a sequence (idle,
 * start, switch the picker mid-run, the record arriving, stop) and a sequence
 * is testable without a renderer; a decision buried in a hook is only ever
 * attested.
 *
 * Returns the SAME object when nothing changes, so the caller's identity check
 * is enough to avoid a render loop.
 */
export function nextAgentRunProviderLatch(
  latch: AgentRunProviderLatch,
  input: AgentRunProviderInput,
): AgentRunProviderLatch {
  // A run just started or just ended, and this mount saw it. At the start the
  // run's own identity wins when it is already known; otherwise this
  // conversation's composer is what the run is being handed. At the end the
  // composer is whatever it offers for the next run.
  if (latch.running !== input.isRunning) {
    return {
      running: input.isRunning,
      driverId: input.isRunning ? input.runDriverId ?? input.selectedDriverId : input.selectedDriverId,
    }
  }
  // Idle: follow the picker, so a run started here latches the truth at once.
  if (!input.isRunning) {
    return latch.driverId === input.selectedDriverId ? latch : { running: false, driverId: input.selectedDriverId }
  }
  // Running: the run's own identity, once known, is the answer and stays it.
  if (input.runDriverId !== null && input.runDriverId !== latch.driverId) {
    return { running: true, driverId: input.runDriverId }
  }
  // Otherwise hold. The picker may have moved; the run did not.
  return latch
}
