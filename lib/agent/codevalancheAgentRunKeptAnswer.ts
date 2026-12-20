import { readCodevalancheAgentProviderAnswer } from "./codevalancheAgentRunAnswerText.ts"

/**
 * Lot fidelitate F1 (9 Oct 2026): the answer a harness turn ended with, as its
 * provider kept it (`external_agent.run`'s output, `assistantMessage`) -- on a
 * finished turn and, since F2, on a failed or stopped one too.
 *
 * The Claude provider keeps EVERY text block of the turn there, so a message
 * the turn wrote between its steps is already on screen, in the answer. The
 * run's steps (`codevalancheAgentRunSteps.ts`) ask `holds` before narrating a
 * message beside their rows, so the same words are never shown twice. Words
 * are compared as words: a paragraph break or a trailing space is no
 * difference, and a message the answer does not hold (a run saved before F1,
 * whose answer was the last block only) is still narrated.
 */
export function createCodevalancheAgentRunKeptAnswer() {
  let kept: { raw: string; flat: string } | null = null
  return {
    /** The turn's terminal output; true when the kept answer changed. */
    accept(output: unknown): boolean {
      const raw = readCodevalancheAgentProviderAnswer(output)
      if (!raw || kept?.raw === raw) return false
      kept = { raw, flat: flattenWords(raw) }
      return true
    },
    /** The kept answer already holds these words. */
    holds(text: string): boolean {
      const flat = flattenWords(text)
      return kept !== null && flat.length > 0 && kept.flat.includes(flat)
    },
  }
}

function flattenWords(text: string): string {
  return text.replace(/\s+/gu, " ").trim()
}
