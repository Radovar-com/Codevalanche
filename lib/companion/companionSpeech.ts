/**
 * Codevalanche Companion — what the speech bubble says.
 *
 * ROTATION IS DETERMINISTIC, NOT RANDOM. The line is chosen by a counter the
 * caller owns, so the same poke sequence gives the same lines every time and a
 * test can assert "three pokes say three different things". A `Math.random()`
 * here would make the one property worth guaranteeing — that you do not hear the
 * same line twice in a row — untestable.
 *
 * Every line is a Studio locale key. The bubble is prose the user reads, so it
 * translates like all other prose; the pet's NAME does not, because a name is a
 * name (see companionPetCatalog.ts).
 */

import type { CompanionMood } from "./companionPetMood.ts"

const MOOD_LINES: Readonly<Record<CompanionMood, readonly string[]>> = {
  idle: ["studio.companion.say.idle", "studio.companion.say.idle2"],
  working: ["studio.companion.say.working", "studio.companion.say.working2"],
  waiting: ["studio.companion.say.waiting"],
  celebrate: ["studio.companion.say.celebrate"],
  worried: ["studio.companion.say.worried"],
  asleep: ["studio.companion.say.asleep"],
}

const POKE_LINES: readonly string[] = [
  "studio.companion.say.poke1",
  "studio.companion.say.poke2",
  "studio.companion.say.poke3",
]

/** How long a bubble stays up before the pet goes quiet again. */
export const COMPANION_SPEECH_MS = 2_600

export function pickCompanionMoodLineKey(mood: CompanionMood, sequence: number): string {
  const lines = MOOD_LINES[mood]
  const index = ((Math.floor(sequence) % lines.length) + lines.length) % lines.length
  return lines[index]
}

export function pickCompanionPokeLineKey(sequence: number): string {
  const index = ((Math.floor(sequence) % POKE_LINES.length) + POKE_LINES.length) % POKE_LINES.length
  return POKE_LINES[index]
}

/** Every key this module can produce, for the locale-coverage test. */
export const COMPANION_SPEECH_KEYS: readonly string[] = [
  ...Object.values(MOOD_LINES).flat(),
  ...POKE_LINES,
]
