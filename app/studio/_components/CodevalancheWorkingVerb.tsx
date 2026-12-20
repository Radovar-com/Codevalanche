"use client"

/**
 * CodevalancheWorkingVerb — the playful word on the live line while a run says
 * only that it is working ("Pondering… · 7s"), with a small cycling glyph.
 *
 * Which word, and when, is `codevalancheWorkingVerbModel.ts`. This file says how
 * the word BEHAVES on a surface:
 *
 *   - ACCESSIBILITY. The accessible text is the plain label the line always
 *     had ("Working · 7s"), untouched. The word, the glyph and the visible
 *     duration are aria-hidden: the word changes every stretch, and a screen
 *     reader told "Cogitating", then "Untangling", then "Sleuthing" learns
 *     nothing it was not already told. No live region either -- the run-status
 *     announcer owns announcements, and keys them on the plain label.
 *   - MOTION. CSS only: the glyph steps through its frames and a sheen crosses
 *     the word. No timer, no effect, nothing scheduled; an unmounted line costs
 *     nothing. Under reduced motion both stop, the glyph rests on one frame and
 *     the word is drawn in plain ink.
 *   - COLOUR. Tokens only. The glyph takes the shared orange swatch, deepened
 *     toward the text colour in light mode until it reads at 4.5:1 on every
 *     light surface; the swatch itself already does on dark ones. The sheen
 *     runs between the secondary and primary text colours, both well above AA.
 *
 * The stylesheet ships with the component as a hoisted `<style>` (React 19
 * dedupes it by `href` and moves it into the head, on the server too), so the
 * word can never reach a screen without the rules that animate and stop it.
 */

import { useCallback, useState, useSyncExternalStore } from "react"
import { WorkingVerbMark } from "@/components/ui/icons"

import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import {
  readCodevalancheAgentRunSteps,
  subscribeCodevalancheAgentRunSteps,
} from "./codevalancheAgentRunStepsStore.ts"
import {
  CODEVALANCHE_WORKING_VERB_KEYS,
  initialCodevalancheWorkingVerbStretch,
  nextCodevalancheWorkingVerbStretch,
  pickCodevalancheWorkingVerbSlot,
  type CodevalancheWorkingVerbStretch,
} from "./codevalancheWorkingVerbModel.ts"

const WORKING_VERB_SHEEN_MS = 2400

/** Exported for the mounted test, which reads the rules the component ships. */
const CODEVALANCHE_WORKING_VERB_CSS = `
.cv-working-verb {
  --cv-working-verb-ink: var(--cv-fg-secondary);
  --cv-working-verb-sheen: var(--cv-fg);
  --cv-working-verb-glyph: color-mix(in srgb, var(--cv-warning) 65%, var(--cv-fg));
  display: inline-flex;
  align-items: baseline;
  min-width: 0;
}
.dark .cv-working-verb {
  --cv-working-verb-glyph: var(--cv-warning);
}
.cv-working-verb__glyph {
  position: relative;
  display: inline-block;
  flex: none;
  width: 1em;
  height: 1em;
  margin-inline-end: 0.375rem;
  color: var(--cv-working-verb-glyph);
  line-height: 1;
  text-align: center;
}
.cv-working-verb__word {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
@supports ((background-clip: text) or (-webkit-background-clip: text)) {
  .cv-working-verb__word {
    background-image: linear-gradient(90deg, var(--cv-working-verb-ink) 0%, var(--cv-working-verb-ink) 40%, var(--cv-working-verb-sheen) 50%, var(--cv-working-verb-ink) 60%, var(--cv-working-verb-ink) 100%);
    background-size: 250% 100%;
    background-position: 100% 0;
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
    animation: cv-working-verb-sheen ${WORKING_VERB_SHEEN_MS}ms linear infinite;
  }
  .cv-working-verb__word:dir(rtl) {
    animation-direction: reverse;
  }
}
@keyframes cv-working-verb-sheen {
  from { background-position: 100% 0; }
  to { background-position: 0% 0; }
}
.cv-working-verb__trailing {
  flex: none;
  white-space: pre;
}
@media (prefers-reduced-motion: reduce) {
  .cv-working-verb__word {
    animation: none;
    background: none;
    color: var(--cv-working-verb-ink);
  }
}
`

export type CodevalancheWorkingVerbProps = {
  /** The run the line belongs to: it seeds the run's own order of words. */
  readonly runKey: string
  /** Which stretch of general state this is (`useCodevalancheWorkingVerbStretch`). */
  readonly stretchIndex: number
  /** What a screen reader hears, exactly as before: "Working · 7s". */
  readonly plainLabel: string
  /** Drawn after the word ("7s"); the plain label already says it, so it is hidden from a screen reader. */
  readonly trailing?: string | null
  /** The cycling glyph. Off where the line already opens with a working mark. */
  readonly glyph?: boolean
  readonly className?: string
}

export function CodevalancheWorkingVerb({
  runKey,
  stretchIndex,
  plainLabel,
  trailing = null,
  glyph = true,
  className,
}: CodevalancheWorkingVerbProps) {
  const slot = pickCodevalancheWorkingVerbSlot(runKey, stretchIndex)
  return (
    <span
      className={className ? `cv-working-verb ${className}` : "cv-working-verb"}
      data-testid="codevalanche-working-verb"
      data-working-verb-slot={slot}
    >
      <style href="codevalanche-working-verb" precedence="default">{CODEVALANCHE_WORKING_VERB_CSS}</style>
      <span className="sr-only">{plainLabel}</span>
      {glyph ? (
        <WorkingVerbMark className="cv-working-verb__glyph" data-testid="codevalanche-working-verb-glyph" />
      ) : null}
      <span aria-hidden="true" className="cv-working-verb__word" data-testid="codevalanche-working-verb-word">
        {studioT(CODEVALANCHE_WORKING_VERB_KEYS[slot]!)}
      </span>
      {trailing ? <span aria-hidden="true" className="cv-working-verb__trailing">{` · ${trailing}`}</span> : null}
    </span>
  )
}

const NO_STEPS_YET = () => null
const NO_SUBSCRIPTION = () => () => {}

/**
 * How many steps the run has taken, from the store its steps list folds into.
 * Read as a number, so the line re-renders when a step starts, not on every
 * streamed event. The server, and the render that hydrates it, know none.
 */
function useCodevalancheWorkingVerbStepAnchor(runId: string | null): number | null {
  const subscribe = useCallback(
    (listener: () => void) => (runId ? subscribeCodevalancheAgentRunSteps(runId, listener) : NO_SUBSCRIPTION()),
    [runId],
  )
  const read = useCallback(() => readCodevalancheAgentRunSteps(runId).snapshot?.totalStepCount ?? null, [runId])
  return useSyncExternalStore(subscribe, read, NO_STEPS_YET)
}

/**
 * The stretch a live line is in. Call it on every render of the line, general
 * or not: a stretch starts when the line turns general, so the hook has to see
 * the concrete steps between them. Implemented with the state-adjustment-
 * during-render pattern, so the first painted frame already has the new word.
 */
export function useCodevalancheWorkingVerbStretch(input: {
  /** The run's id; `null` before it has one. */
  readonly runId: string | null
  /** The line says only that the run works (`isCodevalancheGeneralWorkingState`). */
  readonly general: boolean
}): { readonly runKey: string; readonly stretchIndex: number } {
  const anchor = useCodevalancheWorkingVerbStepAnchor(input.runId)
  const tracked = { runKey: input.runId ?? "current", general: input.general, anchor }
  const [stretch, setStretch] = useState<CodevalancheWorkingVerbStretch>(() => initialCodevalancheWorkingVerbStretch(tracked))
  const next = nextCodevalancheWorkingVerbStretch(stretch, tracked)
  if (next !== stretch) setStretch(next)
  return { runKey: next.runKey, stretchIndex: Math.max(0, next.index) }
}
