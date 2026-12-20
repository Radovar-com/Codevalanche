/**
 * Lot fidelitate F1/F2/F9 (9 Oct 2026): THE ANSWER OF A CLAUDE CODE RUN IS
 * EVERY TEXT BLOCK THE MODEL WROTE, in order, as the person watched it stream.
 *
 * It used to be `result.result`, which Claude Code fills with the LAST text
 * block of the LAST message only: a turn that explained its work in three
 * messages and ended with "Gata." was saved, and shown after a reload, as
 * "Gata.". A failed turn kept nothing of its own (F2), and a Stop in a turn
 * continued by a steer or a background notice kept the earlier turns' results
 * and dropped what the current one had written (F9).
 *
 * The run is a list of turns (a `result` frame closes each); a turn is a list
 * of model messages. A message's words are what streamed as text deltas, which
 * is what the person read; the CLI's complete `assistant` frame completes a
 * message whose stream it extends, and fills one that never streamed. Lane R3
 * (lot D) still holds: within a message the words are glued as they streamed,
 * between two messages there is the paragraph break the conversation showed.
 */

type ClaudeAnswerMessage = { readonly id: string; streamed: string; framed: string }

export function createClaudeCliTurnAnswer() {
  const closedTurns: string[] = []
  let openTurn: ClaudeAnswerMessage[] = []
  const messageFor = (id: string): ClaudeAnswerMessage => {
    const last = openTurn.at(-1)
    if (last?.id === id) return last
    const known = openTurn.find((message) => message.id === id)
    if (known) return known
    const created: ClaudeAnswerMessage = { id, streamed: "", framed: "" }
    openTurn.push(created)
    return created
  }
  return {
    /** A text delta of message `id`: words the person is watching. */
    streamed(id: string, text: string) {
      messageFor(id).streamed += text
    },
    /**
     * The text blocks of one complete `assistant` frame of message `id`. A
     * frame that repeats the message so far replaces it; one that carries only
     * its newest block extends it. Answers the words that never streamed, so
     * the caller can show them live too -- the conversation and the saved
     * answer then say the same thing.
     */
    framed(id: string, text: string): string {
      const message = messageFor(id)
      const previous = message.framed
      message.framed = text.startsWith(previous) ? text : previous + text
      return message.streamed ? "" : message.framed.slice(previous.length)
    },
    /**
     * A `result` frame closed the turn. `reported` is its `result` text, which
     * only checks the turn's words (it is their last block); null for a FAILED
     * turn, whose `result` is the CLI's error and never part of the answer.
     */
    closeTurn(reported: string | null) {
      const body = reconcileClaudeTurnAnswer(joinClaudeAnswerMessages(openTurn), reported)
      openTurn = []
      if (body) closedTurns.push(body)
    },
    /** The closed turns, then whatever the open turn had written (a Stop, a failure, a cut). */
    text(): string {
      return [...closedTurns, joinClaudeAnswerMessages(openTurn).trim()].filter(Boolean).join("\n\n").trim()
    },
  }
}

/** The text blocks of one complete `assistant` frame, in order. */
export function readClaudeAssistantFrameText(content: unknown): string {
  if (!Array.isArray(content)) return ""
  return content
    .filter((block): block is { type: "text"; text: string } =>
      typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text"
      && typeof (block as { text?: unknown }).text === "string")
    .map((block) => block.text)
    .join("")
}

function readClaudeAnswerMessageText(message: ClaudeAnswerMessage): string {
  if (message.framed.length > message.streamed.length && message.framed.startsWith(message.streamed)) return message.framed
  return message.streamed || message.framed
}

function joinClaudeAnswerMessages(messages: readonly ClaudeAnswerMessage[]): string {
  return messages.map(readClaudeAnswerMessageText).filter((text) => text.trim()).join("\n\n")
}

/**
 * A closed turn's answer. When the turn streamed normally every word of its
 * `result` is already in `written`, and `written` is the answer. A `result` the
 * turn never showed -- a turn that wrote nothing, a slash command's output --
 * is still the CLI's own words and is kept after them. Nothing is dropped,
 * nothing is said twice.
 */
function reconcileClaudeTurnAnswer(written: string, reported: string | null): string {
  const text = written.trim()
  const result = reported?.trim() ?? ""
  if (!result) return text
  if (!text) return result
  const flatten = (value: string) => value.replace(/\s+/gu, " ").trim()
  return flatten(text).includes(flatten(result)) ? text : `${text}\n\n${result}`
}
