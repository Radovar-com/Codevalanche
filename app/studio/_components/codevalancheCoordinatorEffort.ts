import type { ChatModelIntelligenceLevel } from "./codevalancheChatModelPolicy"

/**
 * 1.1.73.4 (Maintainer's probe, 22 Nov 2026; his rule of 11 Nov: never lower an
 * agent's reasoning). From 30 Oct to 1.1.73.3 the Coordinator's composer held
 * its effort at "low" with no picker, so every turn the Coordinator took (and
 * the automatic ones after it) ran on "low". The Coordinator now has the same
 * picker as every chat. A "low" it still carries was put there by that rule,
 * never by Maintainer, so it is lifted once to the model's own default, else
 * "high", else the next level up. `null`: nothing to lift.
 */
export function coordinatorEffortToLift(input: {
  readonly selected: ChatModelIntelligenceLevel | null | undefined
  readonly levels: readonly ChatModelIntelligenceLevel[]
  readonly modelDefault: ChatModelIntelligenceLevel | null | undefined
}): ChatModelIntelligenceLevel | null {
  if (input.selected !== "low") return null
  if (input.modelDefault && input.modelDefault !== "low" && input.levels.includes(input.modelDefault)) return input.modelDefault
  if (input.levels.includes("high")) return "high"
  const above = input.levels[input.levels.indexOf("low") + 1]
  return above && above !== "low" ? above : null
}

/**
 * Conversations whose forced "low" was already lifted. Kept across restarts
 * too, so a "low" Maintainer picks afterwards on purpose stays his.
 */
const lifted = new Set<string>()
const LIFTED_KEY = "codevalanche.coordinatorEffortLifted."
export function liftCoordinatorEffortOnce(conversationId: string, storage: Pick<Storage, "getItem" | "setItem"> | null = browserStorage()): boolean {
  if (lifted.has(conversationId)) return false
  lifted.add(conversationId)
  try {
    if (storage?.getItem(LIFTED_KEY + conversationId)) return false
    storage?.setItem(LIFTED_KEY + conversationId, "1")
  } catch { /* no storage: lifted once per app session */ }
  return true
}

function browserStorage(): Storage | null {
  try { return typeof window === "undefined" ? null : window.localStorage } catch { return null }
}
