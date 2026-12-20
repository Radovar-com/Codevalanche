/**
 * Speaking the reply: what every speaker shares.
 *
 * The speaker's contract (voices, a request, a stream, an outcome), which
 * voices are on offer, and the text work done before any engine hears a
 * reply: markdown read as prose, sentences, chunks short enough to stop fast,
 * the language tag, and telling the assistant's own echo from an interjection.
 *
 * NO ENGINE LIVES HERE. Until 11 Nov 2026 this file was an adapter over
 * `window.speechSynthesis`, the Windows voices a WebView2 exposes. The owner
 * heard them and asked for the opposite ("remove the ugly, poor-quality voice;
 * only the quality voice, on any platform"): the only voice is the natural
 * one, played by `app/studio/_components/codevalancheVoiceHostPlayback.ts`,
 * and no code of the app calls the browser's or the system's speech engine.
 *
 * Nothing here touches a global, so it all runs against fakes in Node.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A voice as this app describes it, independent of the engine's own shape. */
export type CodevalancheVoiceSpeechVoice = {
  readonly voiceURI: string
  readonly name: string
  readonly lang: string
  readonly localService: boolean
  readonly isDefault: boolean
}

export type CodevalancheVoiceSpeechAvailability =
  | { readonly kind: "unsupported" }
  | { readonly kind: "checking" }
  | { readonly kind: "no-voices" }
  | { readonly kind: "available"; readonly voices: readonly CodevalancheVoiceSpeechVoice[] }

export type CodevalancheVoiceSpeechClock = {
  setTimeout(run: () => void, delayMs: number): unknown
  clearTimeout(handle: unknown): void
}

export type CodevalancheVoiceSpeechRequest = {
  readonly text: string
  readonly voiceURI: string | null
  readonly languageTag: string | null
  readonly rate: number
  /** Resume point from a previous `cancelled` outcome. */
  readonly startChunk?: number
  /** Actual audio activity, rather than a request to synthesize future audio. */
  readonly onPlaybackStateChange?: (playing: boolean) => void
  /** Boundaries of audio actually played; cancellation never completes a chunk. */
  readonly onPlaybackProgress?: (progress: {
    chunkIndex: number; text: string; state: "started" | "completed" | "interrupted"
    /** The chunk's real audio length, when the speaker knows it (on "started"; the lit words follow it). */
    durationMs?: number
  }) => void
}

export type CodevalancheVoiceSpeechOutcome =
  /**
   * `systemVoiceFallback`: the installed natural voice failed twice and the
   * system voice read the rest instead — heard, but not in the voice the
   * person expects, so the UI says so rather than switching voices silently.
   */
  | { readonly kind: "finished"; readonly systemVoiceFallback?: true; /** Why the natural voice did not read it (voice trace). */ readonly fallbackReason?: string }
  | { readonly kind: "cancelled"; readonly nextChunk: number }
  | { readonly kind: "failed"; readonly error: string }
  | { readonly kind: "empty" }

/**
 * A reply spoken while it is still being written. Sentences are appended as
 * they end; `finish()` says no more will come. The outcome settles like
 * `speak()`'s: `finished` once every appended sentence played, `cancelled`
 * with the sentence index to resume from, `failed`, or `empty` when it was
 * finished with nothing to say.
 */
export type CodevalancheVoiceSpeechStream = {
  append(sentence: string): void
  finish(): void
  readonly outcome: Promise<CodevalancheVoiceSpeechOutcome>
}

export type CodevalancheVoiceSpeechStreamRequest = Omit<CodevalancheVoiceSpeechRequest, "text">

/** Milliseconds into the playable part of a synthesized word. */
export type CodevalancheVoiceCueAttack = { readonly firstSoundMs: number; readonly firstWordMs: number }

/**
 * A short sentence synthesized ahead of time (the acknowledgement), so it can
 * sound the instant it is needed. `play` settles when it ended or was stopped;
 * `onStarted` fires when its audio actually begins.
 */
export type CodevalancheVoiceCue = {
  readonly attack?: CodevalancheVoiceCueAttack | null
  readonly schedulesAudibleOnset?: boolean
  play(input?: { readonly onStarted?: () => void; readonly audibleAfterMs?: number }): Promise<"ended" | "stopped" | "failed">
  stop(): void
}

export type CodevalancheVoiceCueRequest = Pick<CodevalancheVoiceSpeechRequest, "text" | "voiceURI" | "languageTag" | "rate"> & {
  readonly acknowledgement?: boolean
}

export type CodevalancheVoiceSpeaker = {
  listVoices(): readonly CodevalancheVoiceSpeechVoice[]
  subscribe(listener: () => void): () => void
  speak(request: CodevalancheVoiceSpeechRequest): Promise<CodevalancheVoiceSpeechOutcome>
  /**
   * Sentence streaming, offered by speakers that can queue audio (the host
   * speaker). Absent on the browser speaker: the loop then waits for the
   * whole reply, as before.
   */
  speakStream?(request: CodevalancheVoiceSpeechStreamRequest): CodevalancheVoiceSpeechStream
  /**
   * Lowers (0..1) or restores the volume of what is playing, over `rampMs`.
   * Offered by speakers that play in the page; the browser engine cannot.
   */
  setGain?(gain: number, rampMs: number): void
  /** Synthesizes a cue now, to play later without waiting. Null when it cannot. */
  prepareCue?(request: CodevalancheVoiceCueRequest): Promise<CodevalancheVoiceCue | null>
  /**
   * Load the voice now. Talk also supplies the lifetime of its audio output.
   * Settings can warm the model without opening the output.
   */
  warm?(outputSession?: AbortSignal): void
  /** How loud what is playing is right now (RMS, 0..1); null when this speaker cannot tell. */
  readOutputLevel?(): number | null
  /** Recent mono speaker output at 16 kHz, oldest first. Borrowed until the next read. */
  readOutputReference?(): Float32Array | null
  cancel(): void
  dispose(): void
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const CODEVALANCHE_VOICE_SPEECH_RATE_MIN = 0.5
export const CODEVALANCHE_VOICE_SPEECH_RATE_MAX = 2
export const CODEVALANCHE_VOICE_SPEECH_RATE_DEFAULT = 1

/** Beyond this the reply is summarised by stopping at a sentence, not cut off. */
const DEFAULT_MAX_SPOKEN_CHARS = 1_200

// ---------------------------------------------------------------------------
// Support and availability
// ---------------------------------------------------------------------------

/**
 * Three different "no" answers, because they need three different sentences in
 * the UI: no engine at all, an engine that has not delivered its voice list
 * yet, and a machine with genuinely no voices installed.
 */
export function resolveCodevalancheVoiceSpeechAvailability(input: {
  readonly supported: boolean
  readonly voices: readonly CodevalancheVoiceSpeechVoice[]
  readonly settled: boolean
}): CodevalancheVoiceSpeechAvailability {
  if (!input.supported) return { kind: "unsupported" }
  if (input.voices.length > 0) return { kind: "available", voices: input.voices }
  return input.settled ? { kind: "no-voices" } : { kind: "checking" }
}

// ---------------------------------------------------------------------------
// Language tags
// ---------------------------------------------------------------------------

// English language names returned by whisper.cpp, including its legacy model tags.
// Token vocabulary: https://github.com/openai/whisper/blob/main/whisper/tokenizer.py
const LANGUAGE_NAMES: Readonly<Record<string, string>> = {
  afrikaans: "af",
  albanian: "sq",
  amharic: "am",
  arabic: "ar",
  armenian: "hy",
  assamese: "as",
  azerbaijani: "az",
  bashkir: "ba",
  basque: "eu",
  belarusian: "be",
  bengali: "bn",
  bosnian: "bs",
  breton: "br",
  bulgarian: "bg",
  burmese: "my",
  cantonese: "yue",
  catalan: "ca",
  chinese: "zh",
  croatian: "hr",
  czech: "cs",
  danish: "da",
  dutch: "nl",
  english: "en",
  estonian: "et",
  faroese: "fo",
  finnish: "fi",
  french: "fr",
  galician: "gl",
  georgian: "ka",
  german: "de",
  greek: "el",
  gujarati: "gu",
  "haitian creole": "ht",
  hausa: "ha",
  hawaiian: "haw",
  hebrew: "he",
  hindi: "hi",
  hungarian: "hu",
  icelandic: "is",
  indonesian: "id",
  italian: "it",
  japanese: "ja",
  javanese: "jw",
  kannada: "kn",
  kazakh: "kk",
  khmer: "km",
  korean: "ko",
  lao: "lo",
  latin: "la",
  latvian: "lv",
  lingala: "ln",
  lithuanian: "lt",
  luxembourgish: "lb",
  macedonian: "mk",
  malagasy: "mg",
  malay: "ms",
  malayalam: "ml",
  maltese: "mt",
  maori: "mi",
  marathi: "mr",
  mongolian: "mn",
  myanmar: "my",
  nepali: "ne",
  norwegian: "no",
  nynorsk: "nn",
  occitan: "oc",
  pashto: "ps",
  persian: "fa",
  polish: "pl",
  portuguese: "pt",
  punjabi: "pa",
  romanian: "ro",
  russian: "ru",
  sanskrit: "sa",
  serbian: "sr",
  shona: "sn",
  sindhi: "sd",
  sinhala: "si",
  slovak: "sk",
  slovenian: "sl",
  somali: "so",
  spanish: "es",
  sundanese: "su",
  swahili: "sw",
  swedish: "sv",
  tagalog: "tl",
  tajik: "tg",
  tamil: "ta",
  tatar: "tt",
  telugu: "te",
  thai: "th",
  tibetan: "bo",
  turkish: "tr",
  turkmen: "tk",
  ukrainian: "uk",
  urdu: "ur",
  uzbek: "uz",
  vietnamese: "vi",
  welsh: "cy",
  yiddish: "yi",
  yoruba: "yo",
}

/**
 * The whisper engine answers with a name ("romanian") and the voice list speaks
 * BCP-47 ("ro-RO"). One normalised primary subtag reconciles them, so the reply
 * to a Romanian question is not read out by an American voice.
 */
export function normalizeCodevalancheVoiceLanguageTag(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim().toLowerCase()
  if (!trimmed) return null
  if (Object.hasOwn(LANGUAGE_NAMES, trimmed)) return LANGUAGE_NAMES[trimmed]!
  const primary = trimmed.split(/[-_]/)[0] ?? ""
  if (/^[a-z]{2,3}$/.test(primary)) return primary
  return null
}

// ---------------------------------------------------------------------------
// Choosing a voice
// ---------------------------------------------------------------------------

/**
 * The user's pick wins. Failing that, the language of what was just said wins,
 * preferring a LOCAL voice: a "remote" voice in Chromium is a network call to
 * the vendor, which is both a bill and audio leaving the machine.
 */
export function pickCodevalancheVoiceSpeechVoice(
  voices: readonly CodevalancheVoiceSpeechVoice[],
  request: { readonly voiceURI: string | null; readonly languageTag: string | null },
): CodevalancheVoiceSpeechVoice | null {
  if (voices.length === 0) return null
  if (request.voiceURI) {
    const chosen = voices.find((voice) => voice.voiceURI === request.voiceURI)
    if (chosen) return chosen
  }
  const tag = normalizeCodevalancheVoiceLanguageTag(request.languageTag)
  if (tag) {
    const matching = voices.filter((voice) => normalizeCodevalancheVoiceLanguageTag(voice.lang) === tag)
    if (matching.length > 0) {
      return matching.find((voice) => voice.localService) ?? matching[0]!
    }
  }
  return voices.find((voice) => voice.isDefault) ?? voices[0]!
}

// ---------------------------------------------------------------------------
// What gets spoken
// ---------------------------------------------------------------------------

const FENCE = /^\s*(`{3,}|~{3,})/
const HEADING = /^\s*#{1,6}\s+(.*)$/
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+(.*)$/
const BLOCKQUOTE = /^\s*>\s?(.*)$/
const TABLE_ROW = /^\s*\|(.*)\|?\s*$/
const TABLE_RULE = /^[\s|:-]+$/

function stripInlineMarkup(text: string): string {
  let out = text
  out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
  out = out.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
  out = out.replace(/`([^`]*)`/g, "$1")
  out = out.replace(/(\*\*|__)(.+?)\1/g, "$2")
  out = out.replace(/(\*|_)(.+?)\1/g, "$2")
  // A URL read aloud character by character is unusable; the word "link" is the
  // honest summary. Trailing punctuation is put back so the sentence still ends.
  out = out.replace(/https?:\/\/\S+/g, (match) => {
    const trailing = match.match(/[.,;:!?)\]]+$/)?.[0] ?? ""
    return `link${trailing}`
  })
  out = out.replace(/^\s*[-*_]{3,}\s*$/g, "")
  return out.replace(/\s+/g, " ").trim()
}

function endsSentence(text: string): boolean {
  return endsCodevalancheVoiceSentence(text)
}

export function endsCodevalancheVoiceSentence(text: string): boolean {
  return /(?!\u104a)\p{Sentence_Terminal}[\p{Pe}\p{Pf}"']*$/u.test(text.trimEnd())
}

const VOICE_SENTENCE_ABBREVIATIONS = new Set(["mr", "mrs", "ms", "dr", "prof", "sr", "jr", "e.g", "i.e", "vs", "etc"])
function isVoiceAbbreviationAt(text: string, period: number): boolean {
  const token = text.slice(Math.max(0, period - 12), period).match(/[A-Za-z.]+$/u)?.[0]?.toLowerCase()
  return token !== undefined && VOICE_SENTENCE_ABBREVIATIONS.has(token)
}

/** Appended characters may still turn this bare period into a number/title. */
export function isCodevalancheVoiceTrailingPeriodAmbiguous(text: string): boolean {
  const tail = text.trimEnd().slice(-16).normalize("NFKC")
  return tail.endsWith(".") && (/\p{Nd}\.$/u.test(tail) || isVoiceAbbreviationAt(tail, tail.length - 1))
}

/**
 * Markdown into prose. A reply full of backticks, fences and link targets read
 * out literally is unlistenable, and the code itself is on screen anyway — the
 * spoken track says a code block happened and moves on.
 */
export function prepareCodevalancheVoiceSpeechText(
  markdown: string,
  options: { readonly maxChars?: number } = {},
): string {
  const maxChars = options.maxChars ?? DEFAULT_MAX_SPOKEN_CHARS
  const lines = String(markdown ?? "").split(/\r?\n/)
  const blocks: string[] = []
  let paragraph: string[] = []

  const flushParagraph = () => {
    if (paragraph.length === 0) return
    const cleaned = stripInlineMarkup(paragraph.join(" "))
    if (cleaned) blocks.push(cleaned)
    paragraph = []
  }
  const pushBlock = (raw: string) => {
    const cleaned = stripInlineMarkup(raw)
    if (cleaned) blocks.push(cleaned)
  }

  let index = 0
  while (index < lines.length) {
    const line = lines[index]!
    const fence = FENCE.exec(line)
    if (fence) {
      flushParagraph()
      const marker = fence[1]!
      const closingFence = new RegExp(`^\\s*${marker[0]}{${marker.length},}\\s*$`)
      index += 1
      while (index < lines.length && !closingFence.test(lines[index]!)) index += 1
      index += 1
      blocks.push("Code block")
      continue
    }
    if (!line.trim()) {
      flushParagraph()
      index += 1
      continue
    }
    const heading = line.match(HEADING)
    if (heading) {
      flushParagraph()
      pushBlock(heading[1] ?? "")
      index += 1
      continue
    }
    const item = line.match(LIST_ITEM)
    if (item) {
      flushParagraph()
      pushBlock(item[1] ?? "")
      index += 1
      continue
    }
    const quote = line.match(BLOCKQUOTE)
    if (quote) {
      flushParagraph()
      pushBlock(quote[1] ?? "")
      index += 1
      continue
    }
    const row = line.match(TABLE_ROW)
    if (row) {
      flushParagraph()
      const body = row[1] ?? ""
      if (!TABLE_RULE.test(body)) {
        pushBlock(
          body
            .split("|")
            .map((cell) => cell.trim())
            .filter(Boolean)
            .join(" "),
        )
      }
      index += 1
      continue
    }
    paragraph.push(line.trim())
    index += 1
  }
  flushParagraph()

  let joined = ""
  for (const block of blocks) {
    if (!joined) {
      joined = block
      continue
    }
    joined += endsSentence(joined) ? ` ${block}` : `. ${block}`
  }
  return truncateAtSentence(joined, maxChars)
}

function truncateAtSentence(text: string, maxChars: number): string {
  if (!Number.isFinite(maxChars) || maxChars <= 0) return text
  if (text.length <= maxChars) return text
  const window = text.slice(0, maxChars)
  const boundary = lastSentenceEnd(window)
  if (boundary > 0) return window.slice(0, boundary).trim()
  const space = window.lastIndexOf(" ")
  return (space > 0 ? window.slice(0, space) : window).trim()
}

const SPOKEN_SENTENCE_MARKS = /(\p{Sentence_Terminal}+)[\p{Pe}\p{Pf}"']*/gu

function lastSentenceEnd(text: string): number {
  let end = -1
  for (const mark of text.matchAll(SPOKEN_SENTENCE_MARKS)) {
    if (!mark[1]!.endsWith("\u104a")) end = mark.index + mark[0].length
  }
  return end
}

/** The boundaries used by both incremental replies and the finished voice track. */
export function splitCodevalancheVoiceSentences(text: string): string[] {
  return splitSentences(String(text ?? "").replace(/\s+/g, " ").trim())
}

function splitSentences(text: string): string[] {
  const sentences: string[] = []
  let start = 0
  for (const mark of text.matchAll(SPOKEN_SENTENCE_MARKS)) {
    const punctuation = mark[1]!
    if (punctuation.endsWith("\u104a")) continue // a written section or clause
    const last = mark.index + punctuation.length - 1
    const end = mark.index + mark[0].length
    const next = text[end]
    // A period inside a filename or number, including its full-width form,
    // stays inside the sentence. Other scripts can adjoin complete sentences.
    if (next && !/\s/u.test(next) && (/^[.!?]+$/u.test(punctuation) || punctuation.normalize("NFKC") === ".")) continue
    if (punctuation.endsWith(".") && isVoiceAbbreviationAt(text, last)
      && (text[last + 1] === undefined || /\s/u.test(text[last + 1]!))) continue
    const sentence = text.slice(start, end).trim()
    if (sentence) sentences.push(sentence)
    start = end
  }
  const tail = text.slice(start).trim()
  if (tail) sentences.push(tail)
  return sentences
}

function hardSplit(text: string, limit: number): string[] {
  const pieces: string[] = []
  let rest = text
  while (rest.length > limit) {
    const window = rest.slice(0, limit)
    const space = window.lastIndexOf(" ")
    const cut = space > limit * 0.5 ? space : limit
    pieces.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) pieces.push(rest)
  return pieces.filter(Boolean)
}

/**
 * Sentence-aligned chunks under a hard size. Sentence-aligned because a chunk
 * boundary mid-clause is audible; under a hard size because Chromium truncates
 * or stalls on very long utterances, and because a chunk is the unit that
 * barge-in can stop and later resume from.
 */
export function splitCodevalancheVoiceSpeechChunks(text: string, maxChars: number): string[] {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim()
  if (!clean) return []
  const limit = Math.max(1, Math.floor(maxChars))
  const chunks: string[] = []
  let current = ""
  const flush = () => {
    if (current) chunks.push(current)
    current = ""
  }
  for (const sentence of splitSentences(clean)) {
    if (sentence.length > limit) {
      flush()
      for (const piece of hardSplit(sentence, limit)) chunks.push(piece)
      continue
    }
    const candidate = current ? `${current} ${sentence}` : sentence
    if (candidate.length > limit) {
      flush()
      current = sentence
    } else {
      current = candidate
    }
  }
  flush()
  return chunks
}

// ---------------------------------------------------------------------------
// Self-echo
// ---------------------------------------------------------------------------

const SELF_ECHO_MIN_WORDS = 4
const SELF_ECHO_MATCH_RATIO = 0.7

function words(text: string): string[] {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean)
}

/**
 * Is this transcript the assistant's own reply coming back through the mic?
 *
 * Without this, a machine with speakers instead of headphones answers itself:
 * the reply plays, the microphone hears it, the loop transcribes it, sends it,
 * the agent answers THAT, and the app talks to itself until the user pulls the
 * plug. Echo cancellation in the audio graph catches most of it; this catches
 * what leaks through.
 *
 * Aligned word overlap rather than string containment, because whisper makes
 * one or two errors in any run of words, and a strict comparison would let the
 * loop through exactly when it is most confident.
 *
 * SHORT TRANSCRIPTS. By default four words are required, because swallowing a
 * real "stop" is worse than one extra sentence. `minWords` lowers that for the
 * one caller that has independent evidence — the conversation loop, when the
 * utterance was opened by a barge-in DURING a reply, where a two-word fragment
 * is far more likely to be the reply's own opening than a command. Even then
 * the match must be exact (`ratio` 1), so "stop" still gets through unless the
 * assistant had just said the word itself.
 */
export function isCodevalancheVoiceSelfEcho(
  transcript: string,
  reply: string,
  options: { readonly minWords?: number; readonly ratio?: number } = {},
): boolean {
  const minWords = Math.max(1, Math.floor(options.minWords ?? SELF_ECHO_MIN_WORDS))
  const ratio = options.ratio ?? SELF_ECHO_MATCH_RATIO
  const said = words(transcript)
  const spoken = words(reply)
  if (said.length < minWords || spoken.length === 0) return false
  let best = 0
  for (let offset = 0; offset < spoken.length; offset += 1) {
    let matched = 0
    for (let index = 0; index < said.length; index += 1) {
      if (spoken[offset + index] === said[index]) matched += 1
    }
    if (matched > best) best = matched
  }
  return best / said.length >= ratio
}
