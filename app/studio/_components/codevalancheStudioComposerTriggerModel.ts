/**
 * Inserting a trigger sigil (@, /, #) at a caret.
 *
 * The composer already knows how to *detect* a trigger token once it is in the
 * text (`detectCodevalancheStudioSlashCommandTrigger` in
 * `codevalancheStudioSlashCommands.ts`, whose boundary rule this model reuses:
 * a trigger only counts at the start of the text or after whitespace).
 * What was missing is the inverse — a toolbar button that puts the sigil
 * *there* — and that is where the sharp edges live: pressing "@" mid-word
 * produced `foo@` which detects as nothing, and pressing it twice produced
 * `@@` which detects as nothing either.
 *
 * Pure: (text, caret, trigger) -> { text, caret }. No DOM, no refs.
 */

export type StudioComposerTrigger = "@" | "/" | "#"

export const STUDIO_COMPOSER_TRIGGERS: readonly StudioComposerTrigger[] = ["@", "/", "#"]

/**
 * The subset that opens the REFERENCE menu. `/` is excluded on purpose: it has
 * its own menu and its own detector, and its completions are literal insert
 * texts that must NOT go through `replaceStudioComposerTriggerToken` (that
 * replacer appends a trailing space, which would misspell them).
 */
export type StudioComposerReferenceTrigger = Extract<StudioComposerTrigger, "@" | "#">

export const STUDIO_COMPOSER_REFERENCE_TRIGGERS: readonly StudioComposerReferenceTrigger[] = ["@", "#"]

/**
 * The ONE rule that decides whether the reference menu is open, in both
 * directions. Open when the caret sits in an `@`/`#` token, closed when it does
 * not — the same token finder, so "opens on typing" and "closes when the caret
 * leaves" can never disagree.
 *
 * Returns the trigger whose token the caret is in, or null.
 */
export function resolveStudioComposerReferenceTriggerAt(
  text: string,
  caret: number,
): StudioComposerReferenceTrigger | null {
  for (const trigger of STUDIO_COMPOSER_REFERENCE_TRIGGERS) {
    if (findStudioComposerTriggerTokenAt(text, caret, trigger)) return trigger
  }
  return null
}

/**
 * Identity of the token the caret is in — the key a dismissal is remembered
 * against. Escape must keep the menu shut while the user keeps typing INTO the
 * same token, but must not shut it forever: a new token has a new key.
 */
export function buildStudioComposerTriggerTokenKey(
  text: string,
  caret: number,
  trigger: StudioComposerTrigger,
): string | null {
  const token = findStudioComposerTriggerTokenAt(text, caret, trigger)
  if (!token) return null
  return `${trigger}:${token.start}`
}

export type StudioComposerTriggerInsertion = {
  text: string
  caret: number
  /** False when the text was already in the state the caller asked for. */
  changed: boolean
}

export type StudioComposerTriggerToken = {
  /** Index of the sigil itself. */
  start: number
  /** Index one past the end of the query. */
  end: number
  query: string
}

/**
 * The token the caret currently sits in, or null. A token is a sigil at a
 * boundary (start of text or after whitespace) followed by whitespace-free
 * query text that reaches the caret.
 */
export function findStudioComposerTriggerTokenAt(
  text: string,
  caret: number,
  trigger: StudioComposerTrigger,
): StudioComposerTriggerToken | null {
  const cursor = clamp(caret, 0, text.length)
  const before = text.slice(0, cursor)
  let sigilIndex = before.lastIndexOf(trigger)
  while (sigilIndex !== -1) {
    const query = before.slice(sigilIndex + 1)
    if (/\s/.test(query)) return null
    // A query containing the sigil again (`@@`, `//`) is not an open token —
    // same rule the shipped slash detector applies with `query.includes("/")`.
    if (query.indexOf(trigger) !== -1) return null
    const previous = sigilIndex > 0 ? text.charAt(sigilIndex - 1) : ""
    if (sigilIndex === 0 || /\s/.test(previous)) {
      return { start: sigilIndex, end: cursor, query }
    }
    sigilIndex = before.lastIndexOf(trigger, sigilIndex - 1)
  }
  return null
}

/**
 * Insert `trigger` so that it is detectable as a trigger token.
 *
 * - caret at start, or after whitespace: the sigil goes in bare.
 * - mid-word (`foo|`): a separating space is inserted first, so the sigil
 *   lands at a boundary instead of gluing onto the word.
 * - immediately before non-whitespace (`|foo`): a space is added AFTER the
 *   sigil and the caret is parked between them, so `foo` does not become the
 *   query.
 * - caret already inside a token of the same trigger: NO-OP (`changed: false`).
 *   This is the idempotence rule — pressing the button twice must not spell
 *   `@@`, which detects as no trigger at all.
 */
export function insertStudioComposerTrigger(input: {
  text: string
  caret: number
  trigger: StudioComposerTrigger
}): StudioComposerTriggerInsertion {
  const text = input.text
  const caret = clamp(input.caret, 0, text.length)
  const trigger = input.trigger

  const existing = findStudioComposerTriggerTokenAt(text, caret, trigger)
  if (existing) {
    return { text, caret, changed: false }
  }

  const previous = caret > 0 ? text.charAt(caret - 1) : ""
  const next = caret < text.length ? text.charAt(caret) : ""
  const needsLeadingSpace = caret > 0 && !/\s/.test(previous)
  const needsTrailingSpace = next !== "" && !/\s/.test(next)

  const insertion = `${needsLeadingSpace ? " " : ""}${trigger}${needsTrailingSpace ? " " : ""}`
  const nextText = `${text.slice(0, caret)}${insertion}${text.slice(caret)}`
  const nextCaret = caret + (needsLeadingSpace ? 1 : 0) + 1

  return { text: nextText, caret: nextCaret, changed: true }
}

/**
 * Replace the trigger token under the caret with a chosen completion — the
 * other half of the menu round trip. Returns null when the caret is not in a
 * token, so a stale menu selection cannot rewrite unrelated text.
 */
export function replaceStudioComposerTriggerToken(input: {
  text: string
  caret: number
  trigger: StudioComposerTrigger
  replacement: string
}): StudioComposerTriggerInsertion | null {
  const token = findStudioComposerTriggerTokenAt(input.text, input.caret, input.trigger)
  if (!token) return null
  const tail = input.text.slice(token.end)
  const needsTrailingSpace = tail.length === 0 || !/^\s/.test(tail)
  const inserted = `${input.replacement}${needsTrailingSpace ? " " : ""}`
  const text = `${input.text.slice(0, token.start)}${inserted}${tail}`
  return {
    text,
    caret: token.start + inserted.length,
    changed: true,
  }
}

function clamp(value: number, low: number, high: number): number {
  if (!Number.isFinite(value)) return low
  return Math.max(low, Math.min(high, Math.trunc(value)))
}
