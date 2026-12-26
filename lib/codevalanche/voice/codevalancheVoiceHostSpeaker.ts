/**
 * The host speaker: the assistant's voice synthesised by the shell and played
 * INSIDE the page (voice layer phase 1, 2026-09-06).
 *
 * WHY. With `speechSynthesis` the audio is rendered by Windows outside the
 * page: Chromium's echo canceller has no reference for it, the microphone
 * hears the assistant, and the loop interrupts itself (VOICE-RECEIPT-20260906).
 * Here every sentence is a WAV the shell returned, played through WebAudio —
 * a signal the canceller subtracts from the microphone with a delay it
 * measures itself — and a cancel is `source.stop()`, one audio frame.
 *
 * SAME CONTRACT AS THE BROWSER SPEAKER, PLUS STREAMING. `CodevalancheVoiceSpeaker`
 * is what the conversation hook drives: chunked speech with `startChunk` for
 * resume, `cancelled { nextChunk }` for barge-in, `finished`, `failed`,
 * `empty`. This speaker also offers `speakStream`: sentences appended while
 * the model is still writing, so the first syllable is heard after the first
 * sentence rather than after the whole reply. `speak()` is a stream that is
 * appended once and finished.
 *
 * ONE SENTENCE PER CHUNK. The chunk index is the resume point and, for a
 * streamed reply, the sentence index — so chunking must give the same answer
 * for a prefix of the text as for the whole. Sentences are never packed
 * together; only a sentence longer than `maxChunkChars` is split.
 *
 * TWO PORTS, INJECTED. `synthesis` (text → WAV) and `playback` (WAV → sound)
 * are interfaces so the whole speaker runs under node with fakes; the browser
 * adapter lives beside the hook. Sentence N+1 is synthesised while sentence N
 * plays, so the gap between sentences is the engine's latency once, not once
 * per sentence.
 */

import { markLocalFallback } from "../../client-runtime/codevalancheLocalFallback.ts"
import {
  CODEVALANCHE_VOICE_SPEECH_RATE_DEFAULT,
  CODEVALANCHE_VOICE_SPEECH_RATE_MAX,
  CODEVALANCHE_VOICE_SPEECH_RATE_MIN,
  pickCodevalancheVoiceSpeechVoice,
  splitCodevalancheVoiceSentences,
  splitCodevalancheVoiceSpeechChunks,
  type CodevalancheVoiceCue,
  type CodevalancheVoiceCueAttack,
  type CodevalancheVoiceCueRequest,
  type CodevalancheVoiceSpeaker,
  type CodevalancheVoiceSpeechOutcome,
  type CodevalancheVoiceSpeechClock,
  type CodevalancheVoiceSpeechRequest,
  type CodevalancheVoiceSpeechStream,
  type CodevalancheVoiceSpeechStreamRequest,
  type CodevalancheVoiceSpeechVoice,
} from "./codevalancheVoiceSpeechSynthesis.ts"

export const CODEVALANCHE_VOICE_HOST_VOICE_PREFIX = "host:"

export type CodevalancheVoiceHostVoice = {
  readonly id: string
  readonly displayName: string
  readonly language: string
}

export type CodevalancheVoiceHostSynthesis = {
  listVoices(): Promise<{ readonly voices: readonly CodevalancheVoiceHostVoice[]; readonly defaultVoiceId: string | null }>
  subscribeVoices?(listener: () => void): () => void
  speak(request: {
    readonly text: string
    readonly voiceId: string | null
    readonly rate: number
    /** The reply's language, for engines that read every language in every voice. */
    readonly languageTag?: string | null
    readonly signal?: AbortSignal
  }): Promise<Uint8Array>
}

export type CodevalancheVoiceHostPlaybackHandle = {
  /** Settles when the sound ended by itself or was stopped. */
  readonly done: Promise<"ended" | "stopped">
  readonly durationMs?: number
  readonly audibleInMs?: number
  stop(): void
}

export type CodevalancheVoiceHostPlayback = {
  readonly schedulesAudibleOnset?: boolean
  prepareAcknowledgement?(wav: Uint8Array): Promise<CodevalancheVoiceCueAttack | null>
  /** Open the output for Talk. Aborting the session releases the device. */
  warm?(session: AbortSignal): void
  play(wav: Uint8Array, options?: {
    readonly signal?: AbortSignal
    readonly preserveLeadingSilence?: boolean
    readonly preparedCue?: boolean
    readonly audibleAfterMs?: number
  }): Promise<CodevalancheVoiceHostPlaybackHandle>
  /** The volume of everything this playback plays, ramped over `rampMs`. */
  setGain?(gain: number, rampMs: number): void
  /** RMS (0..1) of what is playing now, for the voice sphere; null when unknown. */
  readLevel?(): number | null
  readReference?(): Float32Array | null
  dispose?(): void
}

export type CodevalancheVoiceHostSpeakerOptions = {
  /** A sentence longer than this is split; sentences are never merged. */
  readonly maxChunkChars?: number | ((rate: number) => number)
  /**
   * The reply's first chunk is cut to about this many characters, at a
   * clause, so its first sound waits for a short synthesis; the rest is
   * synthesised while it plays. Absent, the first chunk is like the others.
   */
  readonly firstChunkChars?: number
  readonly clock?: CodevalancheVoiceSpeechClock
  readonly synthesisTimeoutMs?: number
  readonly playbackStartTimeoutMs?: number
  readonly playbackTimeoutMs?: number
}

const DEFAULT_MAX_CHUNK_CHARS = 280

function clampRate(rate: number): number {
  if (!Number.isFinite(rate)) return CODEVALANCHE_VOICE_SPEECH_RATE_DEFAULT
  return Math.min(CODEVALANCHE_VOICE_SPEECH_RATE_MAX, Math.max(CODEVALANCHE_VOICE_SPEECH_RATE_MIN, rate))
}

function resolveMaxChunkChars(configured: number | ((rate: number) => number), rate: number): number {
  if (typeof configured === "number") return configured
  const limit = Math.floor(configured(clampRate(rate)))
  return Number.isFinite(limit) && limit >= 1 ? Math.min(DEFAULT_MAX_CHUNK_CHARS, limit) : DEFAULT_MAX_CHUNK_CHARS
}

export function toCodevalancheVoiceHostVoiceURI(id: string): string {
  return `${CODEVALANCHE_VOICE_HOST_VOICE_PREFIX}${id}`
}

export function fromCodevalancheVoiceHostVoiceURI(voiceURI: string | null): string | null {
  if (!voiceURI || !voiceURI.startsWith(CODEVALANCHE_VOICE_HOST_VOICE_PREFIX)) return null
  const id = voiceURI.slice(CODEVALANCHE_VOICE_HOST_VOICE_PREFIX.length)
  return id || null
}

export function describeCodevalancheVoiceHostVoices(
  voices: readonly CodevalancheVoiceHostVoice[],
  defaultVoiceId: string | null,
): readonly CodevalancheVoiceSpeechVoice[] {
  return voices.map((voice) => ({
    voiceURI: toCodevalancheVoiceHostVoiceURI(voice.id),
    name: voice.displayName,
    lang: voice.language,
    localService: true,
    isDefault: defaultVoiceId !== null && voice.id === defaultVoiceId,
  }))
}

/** One chunk per sentence; only an over-long sentence is split. */
export function splitCodevalancheVoiceHostChunks(text: string, maxChunkChars: number): string[] {
  const chunks: string[] = []
  for (const sentence of splitCodevalancheVoiceSentences(text)) {
    if (sentence.length > maxChunkChars) chunks.push(...splitCodevalancheVoiceSpeechChunks(sentence, maxChunkChars))
    else chunks.push(sentence)
  }
  return chunks
}

/**
 * Hands-free stage 4: the first sentence of a reply in two, so the natural
 * voice (RTF ~0.11 on the owner's CPU: a 5 s sentence takes ~550 ms) starts
 * after a short synthesis. A sentence over `limit * 1.2` is cut by `limit`:
 * at the last clause mark, else before a conjunction for the spoken locale, else at
 * the last space; a comma closes the head so it does not end on a falling
 * full stop. Depends on the sentence alone, so a prefix of the reply and the
 * whole reply still split the same (the chunk index is the resume point).
 */
export function splitCodevalancheVoiceHostFirstChunk(chunk: string, limit: number, languageTag?: string | null): string[] {
  if (chunk.length <= limit * 1.2) return [chunk]
  const window = chunk.slice(0, limit + 1)
  const minimum = Math.floor(limit * 0.4)
  let clauseEnd = 0
  for (const mark of chunk.matchAll(/[,;:](?=\s)|[،؛，、；：]|(?<=\s)[–—](?=\s)/gu)) {
    if (mark.index > limit) break
    if (/\p{Nd}$/u.test(chunk.slice(0, mark.index)) && /^\p{Nd}/u.test(chunk.slice(mark.index + 1))) continue
    if (mark.index >= minimum) clauseEnd = /[–—]/u.test(mark[0]) ? mark.index : mark.index + 1
  }
  if (clauseEnd) return [chunk.slice(0, clauseEnd).trim(), chunk.slice(clauseEnd).trim()]
  let space = window.lastIndexOf(" ")
  if (space < minimum) return [chunk]
  // A size-only split can strand short words between a phrase and its
  // complement. Carry them into the next breath when the head stands on its own.
  const shortTail = /(?:\s+\p{L}[\p{L}\p{M}]{0,2}){1,2}$/u.exec(chunk.slice(0, space))
  if (shortTail && shortTail.index >= minimum) space = shortTail.index
  if (languageTag) {
    try {
      const joins = (["conjunction", "disjunction"] as const).map(type =>
        new Intl.ListFormat(languageTag, { type }).formatToParts(["A", "B"]).find(part => part.type === "literal")?.value)
      let lastJoin = -1
      for (const join of joins) {
        // Only a standalone connector is a safe place to split. Some locales
        // join their list with punctuation or a prefix attached to a word.
        if (join && /^\s+\p{L}[\p{L}\p{M}\s]*\s+$/u.test(join)) lastJoin = Math.max(lastJoin, chunk.lastIndexOf(join, limit))
      }
      if (lastJoin >= minimum) space = lastJoin
    } catch {
      markLocalFallback("voice.locale")
    }
  }
  return [`${chunk.slice(0, space).replace(/[\s,;:–—-]+$/u, "")},`, chunk.slice(space + 1)]
}

type Session = {
  readonly chunks: string[]
  finished: boolean
  cancelled: boolean
  settled: boolean
  readonly controller: AbortController
  handle: CodevalancheVoiceHostPlaybackHandle | null
  /** Wakes the play loop when a sentence arrives or the stream finishes. */
  wake: () => void
  /** Requests one future WAV when a new sentence arrives during playback. */
  prefetch: () => void
}

export function createCodevalancheVoiceHostSpeaker(
  input: {
    readonly synthesis: CodevalancheVoiceHostSynthesis
    readonly playback: CodevalancheVoiceHostPlayback
  },
  options: CodevalancheVoiceHostSpeakerOptions = {},
): CodevalancheVoiceSpeaker {
  const configuredMaxChunkChars = options.maxChunkChars ?? DEFAULT_MAX_CHUNK_CHARS
  const clock = options.clock ?? {
    setTimeout: (run: () => void, ms: number) => setTimeout(run, ms),
    clearTimeout: (handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  }
  const listeners = new Set<() => void>()
  let voices: readonly CodevalancheVoiceSpeechVoice[] = []
  let active: Session | null = null
  let disposed = false
  let voiceReadGeneration = 0

  const loadVoices = async () => {
    if (disposed) return
    const generation = ++voiceReadGeneration
    try {
      const listed = await input.synthesis.listVoices()
      if (disposed || generation !== voiceReadGeneration) return
      voices = describeCodevalancheVoiceHostVoices(listed.voices, listed.defaultVoiceId)
    } catch {
      if (!disposed && generation === voiceReadGeneration) markLocalFallback("voice.voices")
      return
    }
    for (const listener of listeners) {
      try { listener() } catch { markLocalFallback("voice.voices") }
    }
  }
  void loadVoices()
  let unsubscribeVoices = input.synthesis.subscribeVoices?.(loadVoices)

  const stopPlayback = (session: Pick<Session, "handle">) => {
    const handle = session.handle
    session.handle = null
    try { handle?.stop() } catch { markLocalFallback("voice.stop") }
  }

  const cancelSession = (session: Session) => {
    if (session.settled) return
    session.cancelled = true
    session.controller.abort()
    stopPlayback(session)
    session.wake()
  }

  function bounded<T>(pending: Promise<T>, session: Session, ms: number, error: string, discard?: (value: T) => void): Promise<T> {
    return boundedBy(pending, session.controller.signal, ms, error, discard)
  }
  function boundedBy<T>(pending: Promise<T>, signal: AbortSignal, ms: number, error: string, discard?: (value: T) => void): Promise<T> {
    return new Promise((resolve, reject) => {
      let settled = false
      let timer: unknown = null
      const finish = (run: () => void) => {
        if (settled) return
        settled = true
        if (timer !== null) clock.clearTimeout(timer)
        signal.removeEventListener("abort", aborted)
        run()
      }
      const aborted = () => finish(() => reject(new Error("voice_speech_cancelled")))
      pending.then(value => {
        if (settled) {
          try { discard?.(value) } catch { markLocalFallback("voice.stop") }
        } else finish(() => resolve(value))
      }, error => finish(() => reject(error)))
      if (signal.aborted) { aborted(); return }
      signal.addEventListener("abort", aborted, { once: true })
      timer = clock.setTimeout(() => finish(() => reject(new Error(error))), ms)
    })
  }

  const playbackBudgetMs = (handle: CodevalancheVoiceHostPlaybackHandle) =>
    typeof handle.durationMs === "number" && Number.isFinite(handle.durationMs)
      ? Math.min(300_000, Math.max(15_000, handle.durationMs + 5_000)) : 120_000

  const waitForMore = (session: Session) =>
    new Promise<void>((resolve) => {
      session.wake = resolve
    })

  async function run(session: Session, request: CodevalancheVoiceSpeechStreamRequest): Promise<CodevalancheVoiceSpeechOutcome> {
    const start = Math.max(0, Math.floor(request.startChunk ?? 0))
    let voiceId: string | null = null
    const rate = clampRate(request.rate)
    const synthesize = (index: number) => {
      return bounded(input.synthesis.speak({ text: session.chunks[index]!, voiceId, rate, languageTag: request.languageTag, signal: session.controller.signal }), session,
        options.synthesisTimeoutMs ?? 15_000, "voice_synthesis_timeout")
    }

    // Prefetch: the WAV for chunk N+1 is requested as soon as chunk N starts
    // playing, never earlier (a barge-in should not leave a queue of
    // synthesis work behind it).
    // A speculative failure matters only if playback reaches that sentence.
    // Keep its original error and observe rejection even when Stop wins.
    type Prefetched = { wav: Uint8Array } | { error: unknown }
    const prefetch = async (position: number): Promise<Prefetched> => {
      try { return { wav: await synthesize(position) } } catch (error) { return { error } }
    }
    let pending: Promise<Prefetched> | null = null
    let index = start
    let playing = false
    let interruptedReported = false
    const progress = (state: "started" | "completed" | "interrupted", durationMs?: number) => {
      try {
        request.onPlaybackProgress?.({
          chunkIndex: index, text: session.chunks[index] ?? "", state,
          ...(typeof durationMs === "number" ? { durationMs } : {}),
        })
      } catch {
        markLocalFallback("voice.progress")
      }
    }
    const playbackChanged = (next: boolean) => {
      if (playing === next) return
      playing = next
      try { request.onPlaybackStateChange?.(next) } catch { markLocalFallback("voice.state") }
    }
    session.prefetch = () => {
      if (!playing || session.cancelled || session.settled || pending || index + 1 >= session.chunks.length) return
      pending = prefetch(index + 1)
    }
    try {
      // Settings may have a fresher OS list than this mounted composer. Only
      // an explicitly missing selection needs another read; valid/default
      // voices keep their existing fast path and playback session.
      if (fromCodevalancheVoiceHostVoiceURI(request.voiceURI) !== null
        && !voices.some(voice => voice.voiceURI === request.voiceURI)) {
        await bounded(loadVoices(), session, options.synthesisTimeoutMs ?? 15_000, "voice_list_timeout")
      }
      const picked = pickCodevalancheVoiceSpeechVoice(voices, {
        voiceURI: request.voiceURI, languageTag: request.languageTag,
      })
      voiceId = picked ? fromCodevalancheVoiceHostVoiceURI(picked.voiceURI) : null
      while (true) {
        while (index >= session.chunks.length && !session.finished && !session.cancelled) await waitForMore(session)
        if (session.cancelled) return { kind: "cancelled", nextChunk: index }
        if (index >= session.chunks.length) {
          return index === 0 || start >= session.chunks.length ? { kind: "empty" } : { kind: "finished" }
        }
        const chunk = pending ? await pending : { wav: await synthesize(index) }
        if ("error" in chunk) throw chunk.error
        const wav = chunk.wav
        pending = null
        if (session.cancelled) return { kind: "cancelled", nextChunk: index }
        const handle = await bounded(input.playback.play(wav, { signal: session.controller.signal, preserveLeadingSilence: index > start }), session,
          options.playbackStartTimeoutMs ?? 15_000, "voice_playback_start_timeout", late => late.stop())
        if (session.cancelled) {
          stopPlayback({ handle })
          return { kind: "cancelled", nextChunk: index }
        }
        session.handle = handle
        playbackChanged(true)
        interruptedReported = false
        progress("started", handle.durationMs)
        session.prefetch()
        const result = await bounded(handle.done, session, options.playbackTimeoutMs ?? playbackBudgetMs(handle), "voice_playback_timeout")
        session.handle = null
        playbackChanged(false)
        if (result === "stopped" || session.cancelled) {
          progress("interrupted")
          interruptedReported = true
          return { kind: "cancelled", nextChunk: index }
        }
        progress("completed")
        index += 1
      }
    } catch (error) {
      if (session.cancelled) return { kind: "cancelled", nextChunk: index }
      return { kind: "failed", error: error instanceof Error ? error.message : "speech-error" }
    } finally {
      if (playing && !interruptedReported) {
        progress("interrupted")
      }
      session.settled = true
      session.controller.abort()
      stopPlayback(session)
      playbackChanged(false)
      if (active === session) active = null
      session.prefetch = () => {}
    }
  }

  const cues = new Set<CodevalancheVoiceCue>()
  const cuePreparations = new Set<AbortController>()
  // A cue is one WAV, synthesized when it is prepared and played as it is: no
  // session, no chunks, and it never cancels (or is cancelled by) a reply.
  async function prepareCue(request: CodevalancheVoiceCueRequest): Promise<CodevalancheVoiceCue | null> {
    const text = request.text.trim()
    if (disposed || !text) return null
    const controller = new AbortController()
    cuePreparations.add(controller)
    try {
      if (voices.length === 0) await loadVoices()
      if (disposed) return null
      const picked = pickCodevalancheVoiceSpeechVoice(voices, { voiceURI: request.voiceURI, languageTag: request.languageTag })
      const voiceId = picked ? fromCodevalancheVoiceHostVoiceURI(picked.voiceURI) : null
      const wav = await input.synthesis.speak({ text, voiceId, rate: clampRate(request.rate), languageTag: request.languageTag, signal: controller.signal })
      if (disposed) return null
      let attack: CodevalancheVoiceCueAttack | null = null
      // The cue can already play while the browser measures its attack.
      if (request.acknowledgement && input.playback.prepareAcknowledgement) {
        const measure = async () => {
          try {
            attack = await input.playback.prepareAcknowledgement!(wav)
          } catch {
            if (!disposed) markLocalFallback("voice.cue.attack")
          }
        }
        void measure()
      }
      let playing: { controller: AbortController; handle: CodevalancheVoiceHostPlaybackHandle | null } | null = null
      const cue: CodevalancheVoiceCue = {
        get attack() { return attack },
        schedulesAudibleOnset: input.playback.schedulesAudibleOnset === true,
        async play(callbacks) {
          // The same cue is played again on later turns: a stop belongs to one playing.
          if (disposed) return "stopped"
          cue.stop()
          cues.add(cue)
          const controller = new AbortController()
          const session = { controller, handle: null as CodevalancheVoiceHostPlaybackHandle | null }
          playing = session
          let onsetTimer: unknown = null
          try {
            // Hands-free holds the person's words until this ends: a start or
            // an end that never comes has the reply's deadlines.
            const started = await boundedBy(input.playback.play(wav, { signal: controller.signal, preparedCue: true, audibleAfterMs: callbacks?.audibleAfterMs }), controller.signal,
              options.playbackStartTimeoutMs ?? 15_000, "voice_playback_start_timeout", late => late.stop())
            if (controller.signal.aborted || disposed) { stopPlayback({ handle: started }); return "stopped" }
            session.handle = started
            const notifyStarted = () => {
              if (playing !== session) return
              try { callbacks?.onStarted?.() } catch { markLocalFallback("voice.cue.start") }
            }
            if (callbacks?.audibleAfterMs !== undefined && started.audibleInMs) onsetTimer = clock.setTimeout(notifyStarted, started.audibleInMs)
            else notifyStarted()
            return await boundedBy(started.done, controller.signal,
              options.playbackTimeoutMs ?? playbackBudgetMs(started), "voice_playback_timeout")
          } catch {
            stopPlayback(session)
            return controller.signal.aborted ? "stopped" : "failed"
          } finally {
            if (onsetTimer !== null) clock.clearTimeout(onsetTimer)
            controller.abort()
            if (playing === session) { playing = null; cues.delete(cue) }
          }
        },
        stop() {
          const session = playing
          playing = null
          cues.delete(cue)
          if (session) stopPlayback(session)
          session?.controller.abort()
        },
      }
      return cue
    } catch {
      if (!controller.signal.aborted) markLocalFallback("voice.cue")
      return null
    } finally { cuePreparations.delete(controller) }
  }

  const speakStream = (request: CodevalancheVoiceSpeechStreamRequest): CodevalancheVoiceSpeechStream => {
    if (disposed) return {
      append() {}, finish() {},
      outcome: Promise.resolve({ kind: "failed", error: "voice_speaker_disposed" }),
    }
    const maxChunkChars = resolveMaxChunkChars(configuredMaxChunkChars, request.rate)
    if (active) cancelSession(active)
    const session: Session = { chunks: [], finished: false, cancelled: false, settled: false, controller: new AbortController(), handle: null, wake: () => {}, prefetch: () => {} }
    active = session
    const outcome = run(session, request)
    return {
      append(sentence) {
        if (session.finished || session.cancelled || session.settled) return
        const chunks = splitCodevalancheVoiceHostChunks(sentence, maxChunkChars)
        if (chunks.length === 0) return
        if (session.chunks.length === 0 && options.firstChunkChars) {
          chunks.splice(0, 1, ...splitCodevalancheVoiceHostFirstChunk(chunks[0]!, options.firstChunkChars, request.languageTag))
        }
        session.chunks.push(...chunks)
        session.wake()
        session.prefetch()
      },
      finish() {
        session.finished = true
        session.wake()
      },
      outcome,
    }
  }

  return {
    listVoices: () => voices,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    speak(request: CodevalancheVoiceSpeechRequest): Promise<CodevalancheVoiceSpeechOutcome> {
      const stream = speakStream(request)
      stream.append(request.text)
      stream.finish()
      return stream.outcome
    },
    speakStream,
    ...(input.playback.setGain ? { setGain: (gain: number, rampMs: number) => input.playback.setGain!(gain, rampMs) } : {}),
    ...(input.playback.readLevel ? { readOutputLevel: () => input.playback.readLevel!() } : {}),
    ...(input.playback.readReference ? { readOutputReference: () => input.playback.readReference!() } : {}),
    prepareCue,
    cancel() {
      if (active) cancelSession(active)
    },
    dispose() {
      disposed = true
      for (const controller of [...cuePreparations]) controller.abort()
      unsubscribeVoices?.()
      unsubscribeVoices = undefined
      if (active) cancelSession(active)
      for (const cue of [...cues]) cue.stop()
      input.playback.dispose?.()
      listeners.clear()
    },
  }
}
