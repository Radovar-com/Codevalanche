/**
 * Hands-free: which language a phrase is in, and the words as they are sent.
 *
 * WHY. Hands-free asks the engine for the language of every phrase, so the
 * person can move from Romanian to Italian to English between two questions
 * (owner's first real conversation, 30 Oct 2026, three languages in five
 * minutes). On a short phrase the engine guesses: "Auzi, ce model ești?" came
 * back as Russian, "что модель есть?", and was sent like that. The live
 * dictation solves this with a session lock (`codevalancheVoiceLiveDictation.ts`)
 * that needs six seconds of evidence to move; a conversation cannot wait that
 * long, a question in a new language must be answered in it.
 *
 * THE RULE. A phrase keeps the language the engine named when it is the
 * conversation's own, or, when the engine is sure, one this conversation
 * trusts: the interface's, the one dictation last confirmed, or one a long
 * phrase already named. A long phrase (`CODEVALANCHE_VOICE_HANDS_FREE_LANGUAGE_TRUST_MS`) the
 * engine is sure of is trusted whatever it names, and its language is trusted
 * from then on. Any other phrase naming a language nobody has spoken here is
 * decoded again in the conversation's language; that second decode is one
 * phrase on the engine already loaded. Length alone is not enough: a four
 * second Romanian phrase came back as Portuguese, "Me acho que dorir se possa
 * te arruz", and was answered in Portuguese (31 Oct 2026).
 *
 * NOT TOLD IS NOT SURE (11 Nov 2026). "The engine is sure" used to hold
 * whenever no score came with the language, and the native route sent none:
 * the four second phrase above, named Portuguese with no score, moved the
 * conversation to Portuguese again. A language with no score is now unsure:
 * it is kept only when it is the conversation's own, or when there is nothing
 * else to decode in.
 *
 * WHAT THE ENGINE ACTUALLY SAYS (measured the same day on the bundled
 * whisper-server 1.9.2). The plain reply every hands-free phrase asks for
 * names no language at all, so in the installed app `detected` is null and
 * the conversation's language is the one the agent names in its spoken block.
 * The verbose reply names it with its probability (0.998 for a five second
 * sentence, 0.587 for "Ce oră este?") and costs one more encoder pass; letting
 * the engine detect at all ("auto") costs one too. So a phrase too short to
 * tell a language from is sent WITH the conversation's language
 * (`languageForCodevalancheVoiceModeClip`): half the decode, and no "что
 * модель есть?".
 *
 * PURE: no DOM, no timers, no I/O.
 */

import { normalizeCodevalancheVoiceLanguageTag } from "./codevalancheVoiceSpeechSynthesis.ts"

/** A phrase at least this long (the clip, in ms) is trusted whatever language it names. */
export const CODEVALANCHE_VOICE_HANDS_FREE_LANGUAGE_TRUST_MS = 3_000
/** How sure the engine must be (0 to 1) to move to a language nobody has spoken here. */
export const CODEVALANCHE_VOICE_HANDS_FREE_LANGUAGE_MIN_CONFIDENCE = 0.8

export type CodevalancheVoiceHandsFreeLanguageVerdict =
  /** Keep the words and the language. `trust` adds the language to the trusted set. */
  | { readonly kind: "keep"; readonly language: string | null; readonly trust: boolean }
  /** Decode the phrase again, in `language`. */
  | { readonly kind: "redecode"; readonly language: string }

export function judgeCodevalancheVoiceHandsFreeLanguage(input: {
  /** Only a fully formed opening question can override the UI fallback early. */
  readonly text?: string
  /** What the engine named for this phrase (a name or a tag), or null. */
  readonly detected: string | null | undefined
  /** The conversation's language so far, or null before anyone spoke. */
  readonly current: string | null | undefined
  /** Languages this conversation trusts besides `current`. */
  readonly trusted: Iterable<string | null | undefined>
  readonly durationMs: number
  /** How sure the engine is of `detected`, when it says. */
  readonly confidence?: number | null
}): CodevalancheVoiceHandsFreeLanguageVerdict {
  const detected = normalizeCodevalancheVoiceLanguageTag(input.detected)
  const current = normalizeCodevalancheVoiceLanguageTag(input.current)
  if (!detected) return { kind: "keep", language: current, trust: false }
  const trusted = new Set<string>()
  if (current) trusted.add(current)
  for (const tag of input.trusted) {
    const normalized = normalizeCodevalancheVoiceLanguageTag(tag)
    if (normalized) trusted.add(normalized)
  }
  const sure = typeof input.confidence === "number" && input.confidence >= CODEVALANCHE_VOICE_HANDS_FREE_LANGUAGE_MIN_CONFIDENCE
  // "With", from a Romanian conversation in an English interface: trusted, and a guess.
  if (detected === current || (sure && trusted.has(detected))) return { kind: "keep", language: detected, trust: false }
  if (sure && input.durationMs >= CODEVALANCHE_VOICE_HANDS_FREE_LANGUAGE_TRUST_MS) return { kind: "keep", language: detected, trust: true }
  // A short opening question can already be unambiguous. Forcing it through
  // a second decode in the UI language also selects the wrong reply voice.
  // Never extend trust to later turns on this evidence alone.
  if (!current && input.durationMs >= 1200 && input.confidence != null
      && input.confidence >= 0.99 && input.confidence <= 1 && input.text) {
    const phrase = input.text.trim()
    if (/[?？؟]$/u.test(phrase) && (phrase.match(/\p{L}/gu)?.length ?? 0) >= 10
        && (phrase.match(/[\p{L}\p{N}]+/gu)?.length ?? 0) >= 4) {
      return { kind: "keep", language: detected, trust: false }
    }
  }
  // Short or unsure, and in a language nobody has spoken here: the
  // conversation's language, else the first one trusted. With none at all
  // there is nothing better to decode in.
  const fallback = current ?? trusted.values().next().value
  return fallback && fallback !== detected ? { kind: "redecode", language: fallback } : { kind: "keep", language: detected, trust: false }
}

/**
 * Lines whisper writes on its own, from the subtitles it learned on, when a
 * phrase ends in breath or room noise. Matched whole, at the END of the words
 * only: a person who really says "thank you" mid-sentence keeps it.
 *
 * EVERY LANGUAGE OF THE APP, NOT THREE (owner, 11 Nov 2026: "users of every
 * nation ... as covering as possible"). The engine invents these in whatever
 * language it is hearing, and until then only the English, Romanian and
 * Italian ones were taken out: a Turkish or a Japanese speaker's breath still
 * reached the agent as "thanks for watching". The lines are the engine's own
 * and are looked for whatever the conversation's language is. A line that is
 * wrong here matches nothing; none of them is a rule about how a language
 * works.
 */
const WHISPER_INVENTED_LINES: readonly string[] = [
  // Any language: the credit of the volunteer subtitles it was trained on.
  String.raw`[^.!?。！？]*amara\.org[^.!?。！？]*`,
  // English
  String.raw`(?:thanks|thank you) (?:so much )?for (?:watching|listening)`, String.raw`(?:please |don['’]t forget to (?:like and )?)?subscribe(?: and hit the bell| to (?:my|the|our) channel)?`, String.raw`like,?\s*(?:comment|share)(?:,?\s*and)?\s*subscribe(?: to (?:my|the|our) channel)?`, String.raw`subtitles? (?:by|created by)[^.!?]*`,
  // Romanian
  String.raw`(?:(?:vă|va) )?(?:mulțumesc|mulţumesc|multumesc|mulțumim|mulţumim|multumim) (?:frumos )?pentru (?:vizionare|vizionat|atenție|atentie)`, String.raw`(?:nu uitați|nu uitaţi|nu uitati|nu uita) să (?:vă |va |te )?(?:abonați|abonaţi|abonati|abonezi)(?: la canal(?:ul nostru)?)?`, String.raw`(?:dați |dati )?like(?:,?\s*share)?(?: (?:și|si|and) subscribe)?(?: la canal(?:ul nostru)?)?`, String.raw`abonează-te(?: la canal(?:ul nostru)?)?`, String.raw`subtitrar(?:e|ea) realizat[ăa][^.!?]*`,
  // Italian
  String.raw`grazie (?:mille )?per (?:la visione|aver guardato)`, String.raw`sottotitoli (?:creati|a cura) [^.!?]*`,
  // German
  String.raw`(?:vielen dank|danke) fürs? zuschauen`, String.raw`untertitel (?:der|von|im auftrag)[^.!?]*`,
  // French
  String.raw`merci d['’]avoir regardé(?: cette vidéo)?`, String.raw`sous-titr(?:es|age) (?:réalisés|faits|st['’]|société)[^.!?]*`,
  // Spanish
  String.raw`gracias por ver(?: el v[ií]deo)?`, String.raw`subt[ií]tulos (?:realizados|creados|por)[^.!?]*`, String.raw`suscr[ií]bete(?: al canal)?`,
  // Portuguese
  String.raw`obrigad[oa] por assistir`, String.raw`legendas (?:pela|por|da) [^.!?]*`, String.raw`inscreva-se(?: no canal)?`,
  // Russian
  String.raw`спасибо за просмотр`, String.raw`субтитры (?:сделал|создавал|подготовил)[^.!?]*`, String.raw`редактор субтитров[^.!?]*`, String.raw`продолжение следует`,
  // Turkish
  String.raw`[iİ]zlediğiniz için teşekkür(?:ler| ederim| ederiz)`, String.raw`altyazı m\.?\s?k\.?`, String.raw`abone olmayı unutmayın`,
  // Indonesian
  String.raw`terima kasih (?:telah|sudah) menonton`,
  // Vietnamese
  String.raw`cảm ơn (?:các bạn|quý vị|bạn) đã (?:theo dõi|xem)[^.!?]*`, String.raw`hãy (?:đăng ký|subscribe) (?:cho )?kênh[^.!?]*`,
  // Arabic
  String.raw`شكر[اً]+ (?:على المشاهدة|للمشاهدة)`, String.raw`اشتركوا في القناة`, String.raw`ترجمة نانسي قنقر`,
  // Hindi
  String.raw`देखने के लिए धन्यवाद`,
  // Japanese
  String.raw`ご視聴ありがとうございま(?:した|す)`, String.raw`チャンネル登録(?:を)?(?:よろしく)?お願いします`,
  // Korean
  String.raw`시청해\s?주셔서 감사합니다`, String.raw`구독(?:과 좋아요)?[^.!?]*부탁드립니다`,
  // Chinese, both scripts
  String.raw`(?:谢谢|感谢)(?:大家)?(?:的)?(?:观看|收看)`, String.raw`(?:謝謝|感謝)(?:大家)?(?:的)?(?:觀看|收看)`, String.raw`字幕(?:由|志愿者|志願者|提供)[^。.!?]*`, String.raw`请不吝点赞[^。.!?]*`, String.raw`請不吝點贊[^。.!?]*`,
]
/** After the start, or after the mark that closed the sentence before it (in any script), to the end. */
const WHISPER_SUBTITLE_TAILS: readonly RegExp[] = WHISPER_INVENTED_LINES.map(line => new RegExp(`(?:^|[.!?…。！？؟۔।]\\s*)(?:${line})\\s*[.!。！।۔]*$`, "iu"))

/**
 * The words of a phrase as they are sent and shown: whitespace folded, a
 * subtitle line whisper invented at the end removed, the first letter capital.
 * Nothing else is changed: the person's words are theirs.
 */
export function tidyCodevalancheVoiceHandsFreeTranscript(text: string): string {
  let tidy = text.replace(/\s+/g, " ").trim()
  for (let pass = 0; pass < 3; pass += 1) {
    const before = tidy
    for (const tail of WHISPER_SUBTITLE_TAILS) {
      const match = tail.exec(tidy)
      if (!match) continue
      // Keep the mark that ended the sentence before the invented line.
      const keep = match[0].match(/^[.!?…。！？؟۔।]/u)?.[0] ?? ""
      tidy = `${tidy.slice(0, match.index)}${keep}`.trim()
    }
    if (tidy === before) break
  }
  return tidy.replace(/^(["'„«(]*)(\p{Ll})/u, (_match, lead: string, letter: string) => `${lead}${letter.toLocaleUpperCase()}`)
}

/** Whisper's `no_speech_prob` at or above this threshold marks room noise/silence rather than spoken words. */
export const CODEVALANCHE_VOICE_NO_SPEECH_REJECT_PROBABILITY = 0.75
/** Combined threshold: elevated `no_speech_prob` paired with very weak decoder log-probability. */
export const CODEVALANCHE_VOICE_LOW_CONFIDENCE_NO_SPEECH_PROBABILITY = 0.55
export const CODEVALANCHE_VOICE_LOW_CONFIDENCE_AVG_LOGPROB = -1.0

/**
 * Whether whisper's own acoustic/decoder confidence says a transcript was
 * hallucinated on silence or background noise. Language-free: only reads the
 * probabilities the decoder reported. Absent scores never reject real speech.
 */
export function isCodevalancheVoiceLikelyNoSpeechHallucination(input: {
  readonly text: string
  readonly noSpeechProbability?: number | null
  readonly avgLogprob?: number | null
  readonly speechMs?: number | null
}): boolean {
  const noSpeech = input.noSpeechProbability
  if (typeof noSpeech !== "number" || !Number.isFinite(noSpeech)) return false
  if (noSpeech >= CODEVALANCHE_VOICE_NO_SPEECH_REJECT_PROBABILITY) return true
  const logprob = input.avgLogprob
  if (
    noSpeech >= CODEVALANCHE_VOICE_LOW_CONFIDENCE_NO_SPEECH_PROBABILITY
    && typeof logprob === "number"
    && Number.isFinite(logprob)
    && logprob <= CODEVALANCHE_VOICE_LOW_CONFIDENCE_AVG_LOGPROB
  ) {
    return true
  }
  return false
}
