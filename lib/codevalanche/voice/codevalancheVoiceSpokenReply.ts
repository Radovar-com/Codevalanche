/**
 * Hands-free voice: what the agent is told, and what of its answer is SAID.
 *
 * WHY. Voice mode used to read the whole answer aloud — up to 1,200
 * characters, about ninety seconds, with "Code block" said in English in the
 * middle of it. A person talking to an agent wants what a person would say:
 * one or two sentences about what was done or found and what is needed from
 * them, with the details left on screen.
 *
 * HOW. A turn sent from hands-free carries a short instruction after the
 * person's words, wrapped in `<codevalanche_voice_turn>` so every reader of the
 * stored prompt can recognise it and leave it out of what is shown. It asks the
 * agent to open its answer with `<voice>…</voice>`. The text is the same for
 * every route — Claude Code or Codex, a new run, a queued message or a steer —
 * because it is part of the words, not a flag only some routes understand.
 *
 * The answer streams. `readCodevalancheVoiceBlock` decides, on every revision,
 * whether the spoken block is known yet: a marker can arrive split across two
 * chunks, the closing tag can be forgotten, and the block can be missing
 * altogether. When it is missing the first one or two prose sentences are said
 * instead, followed by "the details are on screen" in the speaker's language.
 *
 * PURE: no DOM, no timers, no I/O. The localized phrases are passed in.
 */

export const CODEVALANCHE_VOICE_TURN_OPEN = "<codevalanche_voice_turn>"
export const CODEVALANCHE_VOICE_TURN_CLOSE = "</codevalanche_voice_turn>"
export const CODEVALANCHE_VOICE_BLOCK_OPEN = "<voice>"
export const CODEVALANCHE_VOICE_BLOCK_CLOSE = "</voice>"

/**
 * The most words said from the spoken block: a safety net, not a style. The
 * instruction lets the agent answer as long as a person would (a full answer
 * to a simple question, a short summary of work, everything when asked); the
 * owner heard 35-word answers squeezed into one sentence (30 Oct 2026).
 */
// A technical comparison can take several minutes. Only explicit voice
// blocks get this allowance. The ordinary text fallback remains short.
export const CODEVALANCHE_VOICE_BLOCK_MAX_WORDS = 440
/** The most characters said from an answer that carries no block. */
export const CODEVALANCHE_VOICE_FALLBACK_MAX_CHARS = 250
/**
 * How far into the answer the block may open. The instruction asks for it
 * first; a model that says "Sure." before it has still answered by voice.
 */
const CODEVALANCHE_VOICE_BLOCK_SEARCH_CHARS = 300

/**
 * The instruction itself. English, because it is read by the model, not the
 * person; it asks for the person's own language in the block.
 *
 * 9 Nov 2026 (owner: "how the agent answers, how it reacts, how capable it is
 * of doing things: I want this improved"). Four sentences were added, each for
 * something heard in real conversations:
 * - the words are speech recognition's, so a misheard name is matched to the
 *   project instead of being taken literally or asked about;
 * - the agent keeps all its tools: it does the work, it does not describe it;
 * - before long work it says in one sentence what it is about to do, and the
 *   result in a new block (every block is said, `splitCodevalancheVoiceSpokenParts`);
 * - a question is one short question, and it waits for the answer.
 *
 * 11 Nov 2026 (owner: "as close as it gets to a live conversation"), two
 * sentences changed, both from his conversation of that morning:
 * - "before long work" became "before you use any tool": whether work is long
 *   was the model's guess, and in three turns of eleven it worked first and
 *   spoke after, 5 to 11 s of silence. One short sentence before any tool
 *   costs a second and is how a person on a call works;
 * - an address was read out as "http colon slash slash one two seven...":
 *   nothing is spelled out; it is on screen, and written after the block.
 *
 * 11 Nov 2026, second pass (owner: "fine tunings that cut the reaction time
 * further, or how the answers are worded"). Three more, each for the ear:
 * - the first sentence is a few words that already answer. The voice starts
 *   when the first sentence has ended and takes as long to make as the
 *   sentence is long, so a short opening is heard about half a second sooner
 *   than a long one; and it is not a greeting or the question said back;
 * - numbers and units are written in words, and a name from the code is said
 *   as a person would say it: the voice reads what is written, in thirty-one
 *   languages, and digits and camelCase are where it stumbles;
 * - no "anything else I can help with?" at the end of every answer.
 *
 * THE SAME WORDS LIVE IN RUST: the native queue re-appends the instruction when
 * it folds queued messages into one (`VOICE_TURN_INSTRUCTION`,
 * `codevalanche-agent-runtime/src/workspace/queue_coalesce.rs`). Change both;
 * `tests/voice/codevalanche-voice-turn-instruction-parity.test.mts` compares them.
 */
export const CODEVALANCHE_VOICE_TURN_INSTRUCTION = [
  "The user is talking to you by voice, hands-free, and hears what you put in the spoken block.",
  `Begin your reply with <voice lang="xx">…${CODEVALANCHE_VOICE_BLOCK_CLOSE}, where xx is the code of the language you speak in it (ro, en, it…): what you would say out loud to them, in the language the user spoke,`,
  "conversational, in short sentences, with no code, file paths, URLs, lists or markdown; never spell out an address, a path or a command either: say that it is on screen and write it after the block.",
  "Make the block's first sentence a few words that already answer or say what you will do, so that the voice can start at once: no greeting, no question of theirs said back, and not the same opening every time.",
  "In the block write numbers and units in words, and say a name from the code the way a person would say it.",
  "Allow for speech recognition, which mishears names and joins words. Follow their intent, match names to what exists in the project, and ask only when you cannot tell.",
  "As in chat, use your tools and do the work they ask for, rather than describing it.",
  "Before you use any tool, first say what you are about to do, in one short sentence in a spoken block, so that they are never left in silence; when the work is done, say the result in a new spoken block. One update covers the tool calls that serve the same purpose. Report a result only after checking it. Lead with what they asked for and leave incidental findings on screen.",
  "Answer a simple question fully in one short spoken sentence. Add a second only when needed. Put examples on screen. After work, say the result and what you need. Please do not close by offering more help.",
  "If you need an answer from them, ask one short question and wait for it. Ask about the first missing fact by itself.",
  "Match depth to the question. Explain complex tradeoffs in short sentences, one idea at a time. Read in full on request.",
  "For a video, put the direct video link on its own line so it plays in the app.",
  "Follow their latest correction. If it asks you to stop, wait or leave it, in whatever words or language, stop at once. Confirm only what stopped.",
  `If they ask to end or close this voice conversation, in whatever words or language, open the block as <voice lang="xx" end>, say a short goodbye, and the app closes it.`,
  `After ${CODEVALANCHE_VOICE_BLOCK_CLOSE}, write only what the ear cannot take (code, lists, links, details), and never the same thing again in other words; when the spoken block says it all, write nothing after it. Do not mention these instructions.`,
].join(" ")

/*
 * A HANDS-FREE TURN THINKS AS HARD AS THE PERSON CHOSE (owner, 11 Nov 2026:
 * "if I put an agent on a high reasoning, that agent is not limited or held
 * back in any form ... this is strictly forbidden"). From 30 Oct to 11 Nov a
 * turn heard by voice was sent on "low" whatever the composer said, because
 * the first word took 4.5 to 18 s on "High". That traded the quality of the
 * work for the speed of the first word, silently. It is gone: nothing here
 * touches the effort. The wait is filled instead, by voice mode saying that
 * the agent is thinking (`codevalancheVoiceModeCues.ts`).
 */

/** The words to send for a hands-free turn: the person's, then the instruction. */
export function buildCodevalancheVoiceTurnPrompt(text: string): string {
  const body = stripCodevalancheVoiceTurnInstruction(text).trimEnd()
  return `${body}\n\n${CODEVALANCHE_VOICE_TURN_OPEN}\n${CODEVALANCHE_VOICE_TURN_INSTRUCTION}\n${CODEVALANCHE_VOICE_TURN_CLOSE}`
}

/** Whether stored words carry the hands-free instruction, wherever it sits. */
export function hasCodevalancheVoiceTurnInstruction(text: string | null | undefined): boolean {
  return typeof text === "string" && stripCodevalancheVoiceTurnInstruction(text) !== text
}

/**
 * How every instruction the app ever wrote opens (both wordings since 22 Oct
 * 2026): the marker on its own line, then this. A block opened this way is the
 * app's, wherever it sits; a message that merely quotes the marker is not.
 */
const CODEVALANCHE_VOICE_TURN_BLOCK_START = `${CODEVALANCHE_VOICE_TURN_OPEN}\nThe user is talking to you by voice, hands-free`

/**
 * The person's own words.
 *
 * Every block the app wrote is removed, not only one at the very end. Owner,
 * 12 Nov 2026: two phrases said while the agent worked were drawn as one
 * bubble, joined after each had taken its instruction, and the first one's
 * instruction showed between them ("Trebuie să o eliminăm. <codevalanche_voice_turn>
 * … </codevalanche_voice_turn> Doar pe …"). Whatever joins words that already
 * carry it, they come out clean. The words around a removed block stay
 * separate paragraphs.
 *
 * A block at the very end in another layout (none was ever written) is still
 * removed as before; a message that only quotes the marker keeps every character.
 * THE SAME RULE LIVES IN RUST (`strip_voice`, `queue_coalesce.rs`).
 */
export function stripCodevalancheVoiceTurnInstruction(text: string): string
export function stripCodevalancheVoiceTurnInstruction(text: string | null | undefined): string | null | undefined
export function stripCodevalancheVoiceTurnInstruction(text: string | null | undefined): string | null | undefined {
  if (typeof text !== "string") return text
  const kept: string[] = []
  let rest = text
  let found = false
  for (;;) {
    const open = rest.indexOf(CODEVALANCHE_VOICE_TURN_BLOCK_START)
    if (open < 0) break
    const close = rest.indexOf(`\n${CODEVALANCHE_VOICE_TURN_CLOSE}`, open)
    if (close < 0) break
    kept.push(rest.slice(0, open).trimEnd())
    rest = rest.slice(close + 1 + CODEVALANCHE_VOICE_TURN_CLOSE.length).trimStart()
    found = true
  }
  if (found) return [...kept, rest].filter((part) => part.length > 0).join("\n\n")
  const trimmed = text.trimEnd()
  if (!trimmed.endsWith(CODEVALANCHE_VOICE_TURN_CLOSE)) return text
  const open = trimmed.lastIndexOf(CODEVALANCHE_VOICE_TURN_OPEN)
  if (open < 0) return text
  return trimmed.slice(0, open).trimEnd()
}

/**
 * What the opening marker says about the block, in the agent's own words:
 * `<voice lang="ro">` names the language the block is spoken in, and
 * `<voice lang="ro" end>` asks the app to close the voice conversation once it
 * is said. The agent understands what the person meant, in any language; the
 * app never guesses it from word lists (owner's rule, 30 Oct 2026).
 */
export type CodevalancheVoiceBlockMarker = {
  /** The language tag the agent named, or null. */
  readonly language: string | null
  /** The person asked to end the voice conversation. */
  readonly end: boolean
}

/** On a reading, only what the marker actually said: a plain `<voice>` adds nothing. */
type CodevalancheVoiceBlockMarkerFields = { readonly language?: string; readonly end?: true }

export type CodevalancheVoiceBlockReading =
  /** Not decided yet: the answer may still open (or close) its block. */
  | { readonly kind: "pending" }
  /** The words to say, from the block. `closed` is false when it was capped. */
  | { readonly kind: "block"; readonly spoken: string; readonly closed: boolean } & CodevalancheVoiceBlockMarkerFields
  /**
   * The block is still being written: `spoken` is its sentences that have
   * ended so far. Said at once, and the rest is added as it ends.
   */
  | { readonly kind: "growing"; readonly spoken: string } & CodevalancheVoiceBlockMarkerFields
  /** The answer has no block. */
  | { readonly kind: "absent" }

/**
 * Where the answer stands on its spoken block.
 *
 * - A `<voice>` marker that is still arriving (`<vo` at the end of the text so
 *   far) is pending, never "absent".
 * - A block still arriving is `growing` from its first ended sentence, so the
 *   voice starts while the agent writes; it is cut at
 *   `CODEVALANCHE_VOICE_BLOCK_MAX_WORDS` words, and a block that never closes
 *   ends with the answer.
 * - A block opened inside a code fence is not a block.
 */
export function readCodevalancheVoiceBlock(text: string, complete: boolean): CodevalancheVoiceBlockReading {
  const head = text.trimStart()
  const window = head.slice(0, CODEVALANCHE_VOICE_BLOCK_SEARCH_CHARS + CODEVALANCHE_VOICE_BLOCK_OPEN_MAX_CHARS)
  const open = findVoiceOpenOutsideCodeFence(window)
  if (!open) {
    if (complete) return { kind: "absent" }
    // Still streaming: the marker may be arriving, or may come after a few
    // opening words. Past the search window, or past a line that is clearly
    // the answer's own structure, it is not coming.
    if (head.length === 0 || partialVoiceOpenLength(head) > 0) return { kind: "pending" }
    if (head.length > CODEVALANCHE_VOICE_BLOCK_SEARCH_CHARS || /^(?:```|#|[-*+] |\d+[.)] |\|)/m.test(head)) return { kind: "absent" }
    return { kind: "pending" }
  }
  const marker: CodevalancheVoiceBlockMarkerFields = { ...(open.language ? { language: open.language } : {}), ...(open.end ? { end: true as const } : {}) }
  const inner = head.slice(open.index + open.length)
  const close = inner.indexOf(CODEVALANCHE_VOICE_BLOCK_CLOSE)
  if (close >= 0) {
    const spoken = capCodevalancheVoiceSpokenWords(sanitizeCodevalancheVoiceSpokenText(inner.slice(0, close)))
    return spoken ? { kind: "block", spoken, closed: true, ...marker } : { kind: "absent" }
  }
  const body = complete ? inner : withoutPartial(inner, CODEVALANCHE_VOICE_BLOCK_CLOSE)
  const clean = sanitizeCodevalancheVoiceSpokenText(body)
  const words = countWords(clean)
  if (complete || words > CODEVALANCHE_VOICE_BLOCK_MAX_WORDS) {
    const capped = capCodevalancheVoiceSpokenWords(clean)
    return capped ? { kind: "block", spoken: capped, closed: false, ...marker } : complete ? { kind: "absent" } : { kind: "pending" }
  }
  const sentences = splitSpokenSentences(clean)
  // A mark at the very end of the text so far may not end the sentence yet
  // ("package." of "package.json", the "." before "</voice>").
  let spoken = clean.slice(0, clean.length - sentences.rest.length).trimEnd()
  if (!sentences.rest && !/\s$/u.test(body) && !/[。！？]$/u.test(spoken)) {
    const last = sentences.complete.at(-1)
    if (last) spoken = spoken.slice(0, -last.length).trimEnd()
  }
  return spoken ? { kind: "growing", spoken, ...marker } : { kind: "pending" }
}

/**
 * What the opening marker of an answer says (`CodevalancheVoiceBlockMarker`),
 * or null when the answer has no spoken block (yet).
 */
export function readCodevalancheVoiceBlockMarker(text: string): CodevalancheVoiceBlockMarker | null {
  const head = text.trimStart()
  const open = findVoiceOpenOutsideCodeFence(head.slice(0, CODEVALANCHE_VOICE_BLOCK_SEARCH_CHARS + CODEVALANCHE_VOICE_BLOCK_OPEN_MAX_CHARS))
  return open ? { language: open.language, end: open.end } : null
}

/** At most `CODEVALANCHE_VOICE_BLOCK_MAX_WORDS` words, ending on a sentence mark. */
export function capCodevalancheVoiceSpokenWords(text: string, maxWords = CODEVALANCHE_VOICE_BLOCK_MAX_WORDS): string {
  const words = text.split(/\s+/).filter(Boolean)
  if (words.length <= maxWords) return words.join(" ")
  // Never synthesize a period in the middle of a thought when there
  // is a complete sentence to stop at. Keep the bound for unbroken text.
  for (let i = maxWords - 1; i >= 0; i--) {
    if (/[.!?…。！？]["'”»)]*$/u.test(words[i]!)) return words.slice(0, i + 1).join(" ")
  }
  const cut = words.slice(0, maxWords).join(" ").replace(/[,;:\-–—]+$/u, "")
  return /[.!?…]$/u.test(cut) ? cut : `${cut}.`
}

/**
 * Text that a voice can say: markdown marks, code spans and links reduced to
 * their words, URLs and paths dropped, whitespace folded.
 */
export function sanitizeCodevalancheVoiceSpokenText(text: string): string {
  return text
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .replace(/`+([^`]*)`+/g, (_match, inner: string) => (looksLikePathOrUrl(inner) ? " " : inner))
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/(?:^|\s)(?:[A-Za-z]:)?(?:[\w.-]+[\\/])+[\w.-]+/g, " ")
    .replace(/<\/?[a-z][^>]*>/gi, " ")
    .replace(/[*_~#>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

import type { CodevalancheVoiceSpokenPhrases } from "../../contracts/voice/codevalancheVoiceSpokenPhrasesContract.ts"
export type { CodevalancheVoiceSpokenPhrases } from "../../contracts/voice/codevalancheVoiceSpokenPhrasesContract.ts"

/**
 * What to say for a finished answer with no block: its first one or two prose
 * sentences — never code, a list, a table, a heading, a path or a URL — capped
 * at `CODEVALANCHE_VOICE_FALLBACK_MAX_CHARS`, then "the details are on screen".
 * An answer with no prose at all says only "Done. The details are on screen."
 * An answer said in full — one or two short sentences and nothing else — is
 * not followed by "the details are on screen": there are none.
 */
export function planCodevalancheVoiceFallbackSpeech(text: string, phrases: CodevalancheVoiceSpokenPhrases): string {
  const prose: string[] = []
  let inFence = false
  let skipped = false
  for (const rawLine of text.replace(/\r\n?/g, "\n").split("\n")) {
    const line = rawLine.trim()
    if (/^(```|~~~)/.test(line)) { inFence = !inFence; skipped = true; continue }
    if (inFence || !line) { if (prose.length) prose.push("\n"); continue }
    if (/^(#{1,6}\s|[-*+]\s|\d+[.)]\s|\||>|<\/?[a-z])/i.test(line)) { skipped = true; if (prose.length) prose.push("\n"); continue }
    if (looksLikePathOrUrl(line)) { skipped = true; continue }
    prose.push(line)
  }
  const paragraphs = prose.join(" ").split("\n").filter(part => part.trim())
  const sentences = splitSpokenSentences(sanitizeCodevalancheVoiceSpokenText(paragraphs[0] ?? ""))
  const candidates = sentences.complete.length > 0 ? sentences.complete : sentences.rest ? [sentences.rest] : []
  let spoken = ""
  let said = 0
  for (const sentence of candidates.slice(0, 2)) {
    const next = spoken ? `${spoken} ${sentence}` : sentence
    if (next.length > CODEVALANCHE_VOICE_FALLBACK_MAX_CHARS) break
    spoken = next
    said += 1
  }
  if (!spoken && candidates[0]) {
    const cut = candidates[0].slice(0, CODEVALANCHE_VOICE_FALLBACK_MAX_CHARS).replace(/\s+\S*$/u, "")
    spoken = cut ? `${cut}…` : ""
  }
  if (!spoken) return phrases.doneDetailsOnScreen
  const whole = !skipped && paragraphs.length <= 1 && said === candidates.length
    && (sentences.complete.length === 0 || !sentences.rest)
  // A lead-in to a list ("in two places:") ends as a sentence, not as ":.".
  const ended = /[.!?…]$/u.test(spoken) ? spoken : `${spoken.replace(/[\s:;,–—-]+$/u, "")}.`
  return whole ? ended : `${ended} ${phrases.detailsOnScreen}`
}

/**
 * The answer as it is SHOWN: the `<voice>` markers removed, the sentence kept
 * as an ordinary first paragraph. A marker still arriving at the end of a
 * streaming answer is hidden too, so `<vo` never flashes on screen.
 */
export function hideCodevalancheVoiceBlockMarkers(text: string, streaming = false): string {
  const lead = text.length - text.trimStart().length
  const head = text.slice(lead)
  const window = head.slice(0, CODEVALANCHE_VOICE_BLOCK_SEARCH_CHARS + CODEVALANCHE_VOICE_BLOCK_OPEN_MAX_CHARS)
  const open = findVoiceOpenOutsideCodeFence(window)
  if (!open) {
    if (!streaming || head.length > CODEVALANCHE_VOICE_BLOCK_SEARCH_CHARS + CODEVALANCHE_VOICE_BLOCK_OPEN_MAX_CHARS) return text
    const partial = partialVoiceOpenLength(text)
    return partial > 0 ? text.slice(0, text.length - partial) : text
  }
  const before = head.slice(0, open.index)
  const inner = head.slice(open.index + open.length)
  const close = inner.indexOf(CODEVALANCHE_VOICE_BLOCK_CLOSE)
  if (close < 0) return text.slice(0, lead) + before + (streaming ? withoutPartial(inner, CODEVALANCHE_VOICE_BLOCK_CLOSE) : inner)
  const spoken = inner.slice(0, close).trim()
  // A route that writes several messages in one reply (a preamble, then the
  // answer) can open a block in each: a later block that is its own paragraph
  // is shown the same way.
  const after = inner.slice(close + CODEVALANCHE_VOICE_BLOCK_CLOSE.length).replace(/^[ \t]*\r?\n?/, "")
    .replace(/(\n[ \t]*\r?\n)[ \t]*<voice(?:\s[^<>]{0,80})?>([\s\S]*?)<\/voice>[ \t]*/g, (_match, gap: string, inside: string) => `${gap}${inside.trim()}`)
  const separator = after.length === 0 ? "" : "\n\n"
  return text.slice(0, lead) + before + spoken + separator + after.replace(/^\s*\n/, "")
}

/** The longest opening marker read: `<voice lang="pt-BR" end>` and some room. */
const CODEVALANCHE_VOICE_BLOCK_OPEN_MAX_CHARS = 80
const VOICE_OPEN_PATTERN = /<voice(?:\s([^<>]{0,72}))?>/giu
const VOICE_OPEN_PARTIAL_PATTERN = /<voice\s[^<>]{0,72}$/iu

type VoiceOpen = { readonly index: number; readonly length: number } & CodevalancheVoiceBlockMarker

function findVoiceOpenOutsideCodeFence(text: string): VoiceOpen | null {
  for (const match of text.matchAll(VOICE_OPEN_PATTERN)) {
    const index = match.index ?? 0
    const before = text.slice(0, index)
    const fences = (before.match(/```/g) ?? []).length
    const ticks = (before.replace(/```/g, "").match(/`/g) ?? []).length
    if (fences % 2 !== 0 || ticks % 2 !== 0) continue
    const attributes = match[1] ?? ""
    const language = /(?:^|\s)lang\s*=\s*["']?([A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)["']?/u.exec(attributes)?.[1] ?? null
    const end = /(?:^|\s)end(?:\s*=\s*["']?(?:true|1|yes)["']?)?(?=\s|\/|$)/iu.test(attributes)
    return { index, length: match[0].length, language, end }
  }
  return null
}

/** One part of an answer that is said on its own (`splitCodevalancheVoiceSpokenParts`). */
export type CodevalancheVoiceSpokenPart = { readonly text: string; readonly complete: boolean }

/**
 * AN ANSWER CAN SPEAK MORE THAN ONCE.
 *
 * An agent that has work to do says so first and gives the result afterwards:
 * `<voice>I'll look at the tests.</voice>`, tool calls, then `<voice>Two of
 * them fail…</voice>`. A run's text is one answer, and only its first block was
 * ever said, so the person heard "I'll look" and then nothing: in the owner's
 * own conversations (Oct-Nov 2026) five of the seven answers that used tools
 * were shaped like this, and the result was only on screen.
 *
 * Each spoken block is therefore a part of its own, read by
 * `readCodevalancheVoiceBlock` exactly as a whole answer is: said when its
 * block closes, in the order written. A part ends where the next block opens;
 * every part but the last is finished, the last is as finished as the answer.
 * What is written before the first block belongs to no part once a block
 * exists (a long plan before `<voice>` used to be read instead of the block).
 * An answer with no block is one part, and keeps its fallback.
 *
 * A block opens a part only where an agent writes one: in the first lines of
 * the answer, as before, or at the start of a line (each message of a run
 * starts its own paragraph). `<voice>` named in the middle of a sentence
 * further down, or inside code, is the answer talking about the tag.
 */
export function splitCodevalancheVoiceSpokenParts(text: string, complete: boolean): CodevalancheVoiceSpokenPart[] {
  const starts: number[] = []
  const lead = text.length - text.trimStart().length
  let fences = 0
  let ticks = 0
  let scanned = 0
  for (const match of text.matchAll(VOICE_OPEN_PATTERN)) {
    const index = match.index ?? 0
    const between = text.slice(scanned, index)
    fences += (between.match(/```/g) ?? []).length
    ticks += (between.replace(/```/g, "").match(/`/g) ?? []).length
    scanned = index
    if (fences % 2 !== 0 || ticks % 2 !== 0) continue
    const opensTheAnswer = starts.length === 0 && index - lead <= CODEVALANCHE_VOICE_BLOCK_SEARCH_CHARS
    if (opensTheAnswer || /(?:^|\n)[ \t]*$/u.test(text.slice(0, index))) starts.push(index)
  }
  if (starts.length === 0) return [{ text, complete }]
  return starts.map((start, index) => index + 1 < starts.length
    ? { text: text.slice(start, starts[index + 1]), complete: true }
    : { text: text.slice(start), complete })
}

/** How many characters at the end of `text` are an opening marker still arriving. */
function partialVoiceOpenLength(text: string): number {
  const started = VOICE_OPEN_PARTIAL_PATTERN.exec(text)
  if (started) return started[0].length
  const marker = "<voice"
  for (let length = Math.min(marker.length, text.length); length > 0; length -= 1) {
    if (text.endsWith(marker.slice(0, length))) return length
  }
  return 0
}

function withoutPartial(text: string, marker: string): string {
  for (let length = Math.min(marker.length - 1, text.length); length > 0; length -= 1) {
    if (text.endsWith(marker.slice(0, length))) return text.slice(0, text.length - length)
  }
  return text
}

function looksLikePathOrUrl(text: string): boolean {
  const value = text.trim()
  return /^https?:\/\//i.test(value) || /^(?:[A-Za-z]:)?[\w.-]*[\\/][\w./\\-]*$/.test(value) || /^[\w-]+\.(?:tsx?|jsx?|mjs|cjs|json|md|css|html|py|rs|go|ya?ml|toml|lock)$/i.test(value)
}

function countWords(text: string): number {
  return text.split(/\s+/).filter(Boolean).length
}

/** Sentences that have ended, and whatever follows the last one. */
function splitSpokenSentences(text: string): { complete: string[]; rest: string } {
  const complete: string[] = []
  // A mark counts only when whitespace or the end follows it, so "1.2" and
  // "package.json" stay inside their sentence.
  const pattern = /[。！？]+["'”»)]*|[.!?…]+["'”»)]*(?=\s|$)/gu
  let consumed = 0
  for (const match of text.matchAll(pattern)) {
    const end = match.index + match[0].length
    const sentence = text.slice(consumed, end).trim()
    if (sentence) complete.push(sentence)
    consumed = end
  }
  return { complete, rest: text.slice(consumed).trim() }
}
