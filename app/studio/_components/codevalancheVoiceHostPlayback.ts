"use client"

/**
 * The browser half of the host speaker: WAV bytes from the shell, played
 * through one `AudioContext` (voice layer phase 1, 2026-09-06).
 *
 * Playing INSIDE the page is the whole point — see codevalancheVoiceHostSpeaker
 * — so this adapter does nothing clever: decode, one buffer source, start,
 * and `stop()` that ends the sound within a frame. Talk opens the output on
 * demand while the microphone opens. A Settings preview opens it on playback.
 */

import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import {
  createCodevalancheVoiceHostSpeaker,
  type CodevalancheVoiceHostPlayback,
  type CodevalancheVoiceHostPlaybackHandle,
} from "@/lib/codevalanche/voice/codevalancheVoiceHostSpeaker.ts"
import {
  normalizeCodevalancheVoiceLanguageTag,
  type CodevalancheVoiceSpeaker,
  type CodevalancheVoiceSpeechClock,
  type CodevalancheVoiceSpeechOutcome,
  type CodevalancheVoiceSpeechRequest,
  type CodevalancheVoiceSpeechStream,
  type CodevalancheVoiceSpeechStreamRequest,
} from "@/lib/codevalanche/voice/codevalancheVoiceSpeechSynthesis.ts"
import {
  CODEVALANCHE_NATURAL_VOICES,
  CODEVALANCHE_NATURAL_VOICES_CHANGED_EVENT,
  isCodevalancheNaturalVoiceLanguage,
} from "@/lib/codevalanche/voice/codevalancheNaturalVoiceContract.ts"
import { toCodevalancheVoiceHostVoiceURI } from "@/lib/codevalanche/voice/codevalancheVoiceHostSpeaker.ts"
import { createCodevalancheVoiceRenderReference } from "@/lib/codevalanche/voice/codevalancheVoiceRenderReference.ts"
import { CODEVALANCHE_VOICE_FRAME_MS } from "@/lib/codevalanche/voice/codevalancheVoiceAudioFrames.ts"
// Which voice read each reply goes to main.log with the next page heartbeat (10 Nov 2026).
import { reportCodevalancheStudioVoiceRead } from "./codevalancheStudioPageHeartbeatModel.ts"
import {
  CodevalancheNaturalVoiceError,
  getCodevalancheNaturalVoiceStatus,
  getCodevalancheNaturalVoiceStatusAfterBoot,
  speakCodevalancheNaturalVoice,
  warmCodevalancheNaturalVoice,
} from "./codevalancheNaturalVoiceClient.ts"

type AudioContextLike = {
  readonly state: string
  readonly sampleRate?: number
  readonly destination: AudioNode
  resume(): Promise<void>
  decodeAudioData(data: ArrayBuffer): Promise<AudioBuffer>
  createBufferSource(): AudioBufferSourceNode
  createGain?(): GainNode
  createAnalyser?(): AnalyserNode
  readonly currentTime?: number
  readonly outputLatency?: number
  close?(): Promise<void>
}

type ScopeLike = {
  readonly AudioContext?: new () => AudioContextLike
  readonly webkitAudioContext?: new () => AudioContextLike
  readonly performance?: Pick<Performance, "now">
}

/** Supertonic can prepend several hundred milliseconds of near-digital silence.
 * For cropping we protect a single quiet sample on any channel. For scheduling
 * a word we require energy over 4 ms, so a stray low-level spike cannot date it. */
function voicePlaybackOnset(buffer: AudioBuffer, threshold: number, windowMs = 0): number | null {
  const rate = buffer.sampleRate
  if (!buffer.numberOfChannels || !Number.isFinite(rate) || rate <= 0) return null
  const limit = Math.min(buffer.length, Math.floor(rate))
  const window = Math.max(1, Math.round(windowMs * rate / 1_000))
  let first = limit
  for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
    const samples = buffer.getChannelData(channel)
    for (let i = 0; i < first; i += window) {
      const end = Math.min(i + window, limit)
      let onset = end, energy = 0
      for (let k = i; k < end; k++) {
        const sample = samples[k]!
        energy += sample * sample
        if (onset === end && Math.abs(sample) >= threshold) onset = k
      }
      if (onset < first && energy >= (end - i) * threshold ** 2) { first = onset; break }
    }
  }
  return first === limit ? null : first / rate
}

const CUE_AUDIBLE_LEVEL = .001

/** A prepared voice may contain isolated clicks before its first 4 ms of voiced
 * energy. Keep the quiet attack and its timing, but a click must not announce a
 * receipt that can still be revoked. Immediate playback uses the original WAV
 * whenever this scheduled buffer needed a peak reduced. */
function limitScheduledCuePrecursors(buffer: AudioBuffer, from: number, until: number) {
  const start = Math.round(from * buffer.sampleRate)
  const end = Math.round(until * buffer.sampleRate)
  let changed = false
  for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
    const samples = buffer.getChannelData(channel)
    for (let i = start; i < end; i++) {
      if (Math.abs(samples[i]!) >= CUE_AUDIBLE_LEVEL) {
        samples[i] = Math.sign(samples[i]!) * CUE_AUDIBLE_LEVEL * .8
        changed = true
      }
    }
  }
  return changed
}

function decodeWav(audio: AudioContextLike, wav: Uint8Array) {
  // decodeAudioData detaches the supplied bytes. The cue owns this WAV across turns.
  return audio.decodeAudioData(wav.buffer.slice(wav.byteOffset, wav.byteOffset + wav.byteLength) as ArrayBuffer)
}

export function createCodevalancheVoiceWebAudioPlayback(scope: unknown): CodevalancheVoiceHostPlayback | null {
  const Ctor = (scope as ScopeLike | null)?.AudioContext ?? (scope as ScopeLike | null)?.webkitAudioContext
  if (typeof Ctor !== "function") return null
  const clock = (scope as ScopeLike).performance ?? globalThis.performance
  let context: AudioContextLike | null = null
  // One volume for everything played here: barge-in lowers it while the person
  // may be talking over the reply, and raises it back if they were not.
  let master: GainNode | null = null
  // A tap beside the speakers, not in front of them: the voice sphere follows
  // how loud the reply really is, and a missing analyser changes no sound.
  let analyser: AnalyserNode | null = null
  let levelSamples: Float32Array<ArrayBuffer> | null = null
  let readReference: (() => Float32Array) | null = null
  let gain = 1
  let disposed = false
  let outputSession: AbortSignal | null = null
  let prepared = new WeakMap<Uint8Array, { buffer: AudioBuffer; offset: number; onset: number; limited: boolean }>()
  const playing = new Set<CodevalancheVoiceHostPlaybackHandle>()
  const releaseContext = () => {
    outputSession?.removeEventListener("abort", releaseContext)
    outputSession = null
    for (const handle of [...playing]) handle.stop()
    const previous = context
    context = null
    prepared = new WeakMap()
    master = null
    analyser = null
    levelSamples = null
    readReference = null
    void previous?.close?.().catch(() => {})
  }
  const assertActive = (signal?: AbortSignal) => {
    if (disposed || signal?.aborted) throw new Error("voice_playback_cancelled")
  }
  const ensureContext = async (openReference = false): Promise<AudioContextLike> => {
    if (!context) {
      context = new Ctor()
      master = context.createGain?.() ?? null
      if (master) { master.gain.value = gain; master.connect(context.destination) }
      try {
        analyser = context.createAnalyser?.() ?? null
        if (analyser && master) { analyser.fftSize = 512; master.connect(analyser) } else analyser = null
      } catch { analyser = null }
    }
    const audio = context
    if (openReference && master && audio.createAnalyser && audio.sampleRate) {
      try {
        const tap = audio.createAnalyser()
        const read = createCodevalancheVoiceRenderReference(tap, audio.sampleRate)
        master.connect(tap)
        readReference = read
      } catch { readReference = null }
    }
    if (audio.state === "suspended") await audio.resume()
    if (audio !== context || audio.state !== "running") throw new Error("voice_playback_context_unavailable")
    return audio
  }
  return {
    schedulesAudibleOnset: true,
    async prepareAcknowledgement(wav) {
      const audio = context
      if (!outputSession || audio?.state !== "running") return null
      const buffer = await decodeWav(audio, wav)
      if (context !== audio || !outputSession) return null
      const offset = Math.max(0, (voicePlaybackOnset(buffer, .0001) ?? 0) - .01)
      const onset = voicePlaybackOnset(buffer, CUE_AUDIBLE_LEVEL, 4)
      // Stronger, sustained energy estimates when the word becomes distinct.
      // It ranks prepared alternatives and never trims the retained consonant.
      const word = voicePlaybackOnset(buffer, .008, 8)
      if (onset === null || word === null) return null
      const limited = limitScheduledCuePrecursors(buffer, offset, onset)
      prepared.set(wav, { buffer, offset, onset, limited })
      return { firstSoundMs: (onset - offset) * 1_000, firstWordMs: (Math.max(onset, word) - offset) * 1_000 }
    },
    warm(session) {
      if (disposed || session.aborted || outputSession === session) return
      if (outputSession) releaseContext()
      outputSession = session
      session.addEventListener("abort", releaseContext, { once: true })
      void ensureContext(true).catch(() => { if (outputSession === session) releaseContext() })
    },
    async play(wav: Uint8Array, options): Promise<CodevalancheVoiceHostPlaybackHandle> {
      const signal = options?.signal
      const audibleAt = options?.audibleAfterMs === undefined ? null : clock.now() + options.audibleAfterMs
      assertActive(signal)
      const audio = await ensureContext()
      assertActive(signal)
      const ready = options?.preparedCue && !options.preserveLeadingSilence ? prepared.get(wav) : undefined
      const buffer = ready && (audibleAt !== null || !ready.limited) ? ready.buffer : await decodeWav(audio, wav)
      assertActive(signal)
      if (audio !== context) throw new Error("voice_playback_cancelled")
      const offset = options?.preserveLeadingSilence ? 0 : ready?.offset ?? Math.max(0, (voicePlaybackOnset(buffer, 0.0001) ?? 0) - (options?.preparedCue ? 0.01 : 0.05))
      let delay = 0
      let audibleInMs: number | undefined
      if (audibleAt !== null) {
        const onset = ready?.onset ?? voicePlaybackOnset(buffer, CUE_AUDIBLE_LEVEL, 4)
        if (!Number.isFinite(audibleAt) || onset === null || audio.currentTime === undefined) throw new Error("voice_cue_onset_unavailable")
        if (!ready) limitScheduledCuePrecursors(buffer, offset, onset)
        const attack = Math.max(0, onset - offset)
        // The audio advances in the device queue after the browser renders it.
        // Spend at most one of the two capture frames reserved after a return
        // at 600 ms. A high-latency headset must not consume the entire veto.
        const outputLatency = audio.outputLatency ?? 0
        const advance = Number.isFinite(outputLatency) ? Math.min(Math.max(0, outputLatency), CODEVALANCHE_VOICE_FRAME_MS / 1_000) : 0
        delay = Math.max(0, (audibleAt - clock.now()) / 1_000 - attack - advance)
        audibleInMs = (delay + attack) * 1_000
      }
      const source = audio.createBufferSource()
      source.buffer = buffer
      source.connect(master ?? audio.destination)
      let settle: (result: "ended" | "stopped") => void = () => {}
      let settled = false
      const done = new Promise<"ended" | "stopped">((resolve) => {
        settle = (result) => {
          if (settled) return
          settled = true
          signal?.removeEventListener("abort", stop)
          playing.delete(handle)
          try { source.disconnect() } catch {}
          resolve(result)
        }
      })
      source.onended = () => settle("ended")
      const stop = () => {
        settle("stopped")
        try { source.stop() } catch { /* already stopped */ }
      }
      const handle: CodevalancheVoiceHostPlaybackHandle = {
        done,
        durationMs: (delay + buffer.duration - offset) * 1_000,
        audibleInMs,
        stop,
      }
      playing.add(handle)
      signal?.addEventListener("abort", stop, { once: true })
      try { assertActive(signal); source.start(delay > 0 ? audio.currentTime! + delay : 0, offset) }
      catch (error) { stop(); throw error }
      return handle
    },
    setGain(next: number, rampMs: number) {
      gain = Math.min(1, Math.max(0, Number.isFinite(next) ? next : 1))
      if (!master || !context) return
      const now = context.currentTime ?? 0
      const param = master.gain
      param.cancelScheduledValues(now)
      param.setValueAtTime(param.value, now)
      param.linearRampToValueAtTime(gain, now + Math.max(0, rampMs) / 1_000)
    },
    readLevel() {
      if (!analyser) return null
      if (playing.size === 0) return 0
      levelSamples ??= new Float32Array(analyser.fftSize)
      analyser.getFloatTimeDomainData(levelSamples)
      let sum = 0
      for (const sample of levelSamples) sum += sample * sample
      return Math.sqrt(sum / levelSamples.length)
    },
    readReference() {
      if (!readReference || context?.state !== "running") return null
      try { return readReference() }
      catch { readReference = null; return null }
    },
    dispose() {
      if (disposed) return
      disposed = true
      releaseContext()
    },
  }
}

type NaturalScope = ScopeLike & {
  readonly fetch?: (input: string, init: RequestInit) => Promise<Response>
  addEventListener?(type: string, listener: () => void): void
  removeEventListener?(type: string, listener: () => void): void
}

const NATURAL_PREFIX = toCodevalancheVoiceHostVoiceURI("local:")

/**
 * How long a reply the natural voice could read waits for "is it installed?"
 * before it is left unread (the status read's own timeout is 5 s).
 */
export const CODEVALANCHE_NATURAL_VOICE_STATUS_WAIT_MS = 4_000

/** How long after each failed status read the speaker asks again by itself. */
const STATUS_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000, 8_000]

/** Natural voice refusals a second try would only repeat. */
const NATURAL_FINAL_FAILURES: ReadonlySet<string> = new Set(["missing", "auth", "permission", "request"])

/** Why a reply was left unread: the natural voice is not on this computer. */
export const CODEVALANCHE_VOICE_UNREAD_MISSING = "natural-voice-missing"
/** Why a reply was left unread: the natural voice does not speak its language. */
export const CODEVALANCHE_VOICE_UNREAD_LANGUAGE = "natural-voice-language"

/** Whether this page can play the natural voice at all: it asks the app for the sound and plays it itself. */
export function isCodevalancheNaturalVoicePlayable(scope: unknown): boolean {
  const browser = scope as NaturalScope | null
  return typeof browser?.fetch === "function" && typeof (browser.AudioContext ?? browser.webkitAudioContext) === "function"
}

/**
 * The speaker of voice mode and of Settings > Voice: the natural voice, and
 * nothing else.
 *
 * ONLY THE GOOD VOICE (owner, 11 Nov 2026: "remove the ugly, poor-quality
 * voice so that only the quality voice is left; never a poor-quality voice,
 * on any platform"). Until that day this speaker merged three engines: the
 * natural voice, the system's (Windows OneCore through the shell) and the
 * browser's `speechSynthesis`, and fell from one to the next whenever the
 * better one was missing, did not speak the language, or failed. Each of
 * those falls was a moment he heard the robotic voice. There is no fall left:
 * this module does not import the system or the browser speaker, so no reply,
 * cue or preview can reach them. A reply the natural voice cannot read is not
 * read: its outcome is `failed` with the reason (one of the two constants
 * above, or the engine's own), voice mode says so on screen, and main.log
 * keeps it (a voice read with voice "none").
 */
export function createCodevalancheVoiceSpeakerForScope(
  scope: unknown,
  clock: CodevalancheVoiceSpeechClock,
): CodevalancheVoiceSpeaker {
  const browser = scope as NaturalScope | null
  const playback = browser && typeof browser.fetch === "function" ? createCodevalancheVoiceWebAudioPlayback(scope) : null
  const unread = (reason: string, chars: number | null): CodevalancheVoiceSpeechOutcome => {
    reportCodevalancheStudioVoiceRead({ voice: "none", chars, reason })
    return { kind: "failed", error: reason }
  }
  /** A stream nobody reads: it settles `failed` with the reason once it is finished, `cancelled` on Stop. */
  const unreadStream = (reason: string, sessions?: Set<{ cancel(): void }>): CodevalancheVoiceSpeechStream => {
    let chars = 0
    let settled = false
    let resolve!: (outcome: CodevalancheVoiceSpeechOutcome) => void
    const outcome = new Promise<CodevalancheVoiceSpeechOutcome>(settle => { resolve = settle })
    const settle = (result: () => CodevalancheVoiceSpeechOutcome) => {
      if (settled) return
      settled = true
      sessions?.delete(session)
      resolve(result())
    }
    const session = { cancel() { settle(() => ({ kind: "cancelled", nextChunk: 0 })) } }
    sessions?.add(session)
    return {
      outcome,
      append(sentence: string) { if (!settled) chars += sentence.length },
      finish() { settle(() => unread(reason, chars)) },
    }
  }
  if (!playback || !browser?.fetch) {
    // A page that cannot play the natural voice has no voice: replies stay on screen.
    return {
      listVoices: () => [],
      subscribe: () => () => {},
      speak: request => Promise.resolve(unread(CODEVALANCHE_VOICE_UNREAD_MISSING, request.text.length)),
      speakStream: () => unreadStream(CODEVALANCHE_VOICE_UNREAD_MISSING),
      prepareCue: () => Promise.resolve(null),
      cancel: () => {},
      dispose: () => {},
    }
  }

  const fetchScope = { fetch: browser.fetch.bind(browser) }
  const natural = createCodevalancheVoiceHostSpeaker({
    synthesis: {
      async listVoices() { return { voices: CODEVALANCHE_NATURAL_VOICES, defaultVoiceId: "local:F1" } },
      async speak(request) {
        if (request.voiceId !== "local:F1" && request.voiceId !== "local:M1") {
          throw new Error(studioT("studio.voice.selectedNaturalVoiceUnavailable"))
        }
        const language = normalizeCodevalancheVoiceLanguageTag(request.languageTag ?? null)
        const voiceId = request.voiceId
        const speak = () => speakCodevalancheNaturalVoice(fetchScope, {
          text: request.text, voiceId, rate: request.rate,
          ...(isCodevalancheNaturalVoiceLanguage(language) ? { language } : {}),
          signal: request.signal,
        })
        // Once more before the reply changes voice: one busy moment is not worth that.
        const attempt = () => speak().catch(error => {
          if (request.signal?.aborted || !(error instanceof CodevalancheNaturalVoiceError) || error.reason !== "busy") throw error
          return speak()
        })
        // Robotic voice (9 Nov 2026): any other failure of a sentence (engine
        // error, timeout, lost connection) is tried once more, whole, before the
        // reply may leave the natural voice. A refusal that would only repeat
        // (not installed, no permission, a request the engine rejects) is not.
        return attempt().catch(error => {
          if (request.signal?.aborted || (error instanceof CodevalancheNaturalVoiceError && NATURAL_FINAL_FAILURES.has(error.reason))) throw error
          return attempt()
        })
      },
    },
    playback,
  }, { clock, synthesisTimeoutMs: 50_000, maxChunkChars: rate => Math.min(280, Math.floor(220 * rate)), firstChunkChars: 40 })
  let installed = false
  let statusKnown = false
  // The status read failed, or a sentence already waited the whole cap for it:
  // later sentences do not wait again (they are left unread, with the reason)
  // until a read answers.
  let statusGaveUp = false
  let disposed = false
  let refreshGeneration = 0
  let statusController: AbortController | null = null
  const statusWaiters = new Set<() => void>()
  const releaseStatusWaiters = () => { for (const release of [...statusWaiters]) release() }
  /** Resolves once "is the natural voice installed?" has an answer, or after `capMs` (null: no cap). */
  const waitForStatus = (capMs: number | null): Promise<void> => {
    if (statusKnown || statusGaveUp || disposed) return Promise.resolve()
    return new Promise(resolve => {
      let timer: unknown = null
      const release = () => {
        if (!statusWaiters.delete(release)) return
        if (timer !== null) clock.clearTimeout(timer)
        resolve()
      }
      statusWaiters.add(release)
      if (capMs !== null) timer = clock.setTimeout(() => { timer = null; statusGaveUp = true; release() }, capMs)
    })
  }
  let waiting: { cancel(): void } | null = null
  const cancelWaiting = () => { waiting?.cancel() }
  const bufferedSessions = new Set<{ cancel(): void }>()
  const listeners = new Set<() => void>()
  const notify = () => { for (const listener of listeners) listener() }
  // ASKED AGAIN (owner, 10 Nov 2026: "the voice is still that horrible one").
  // One failed or timed-out status read used to settle the question for the
  // life of this speaker: every reply after it went to the system voice, with
  // no notice, until the project was opened again. On his 1.1.54 the natural
  // voice read nothing for a whole conversation and was first loaded when the
  // next one started. A read that fails is now tried again by itself (after 1,
  // 3 and 8 s), and whenever a reply, a cue or a warm-up finds the answer still
  // missing. The first read keeps waiting for the boot; a retry does not.
  //
  // NEVER SETTLED FOR GOOD (owner, same day: "the beautiful voice does not
  // start at all"). His log shows the natural voice loaded once, minutes after
  // voice conversations that never asked for it, so the retry above is not
  // enough: whatever left this speaker without a "ready" answer (a read that
  // failed, one still waiting behind the boot, or an answer that was "not
  // ready" at that moment) must not last. Until the natural voice is known to
  // be installed, the question is asked again when voice mode starts and every
  // 45 s while it runs (`voiceModeRunning`, from the warm-up), and a read still
  // waiting behind the boot after a sentence gave up on it is replaced by a
  // direct one. The reply that asks waits for that answer (a few milliseconds
  // on a healthy computer, never longer than the cap, and not at all once
  // three reads in a row have failed), so it is itself read by the natural
  // voice instead of being left unread.
  let statusRetry: unknown = null
  let statusFailures = 0
  let statusReadIsDirect = false
  const askStatusAgain = (voiceModeRunning = false) => {
    if (disposed || installed) return
    if (statusController !== null ? statusReadIsDirect || !statusGaveUp : statusKnown ? !voiceModeRunning : !statusGaveUp) return
    if (statusRetry !== null) { clock.clearTimeout(statusRetry); statusRetry = null }
    if (!statusKnown && statusFailures < STATUS_RETRY_DELAYS_MS.length) statusGaveUp = false
    refresh(true)
  }
  /** Resolves when the status read in flight answers or fails; at once when none is. */
  const waitForStatusRead = (): Promise<void> => statusController === null ? Promise.resolve() : new Promise(resolve => {
    const release = () => { statusWaiters.delete(release); resolve() }
    statusWaiters.add(release)
  })
  const refresh = (again = false) => {
    statusController?.abort()
    const controller = new AbortController()
    statusController = controller
    statusReadIsDirect = again
    const generation = ++refreshGeneration
    // N26 (13 Oct 2026): the after-boot read, so this speaker, created with the
    // composer, does not take a connection the first prompt's permission request
    // is queued for. Robotic voice (9 Nov 2026): until it answers, a reply the
    // natural voice could read WAITS for it (at most the cap below).
    void (again ? getCodevalancheNaturalVoiceStatus : getCodevalancheNaturalVoiceStatusAfterBoot)(fetchScope, { signal: controller.signal }).then(status => {
      if (disposed || generation !== refreshGeneration) return
      statusKnown = true
      statusGaveUp = false
      statusFailures = 0
      const next = status.state === "ready"
      if (next !== installed) { installed = next; notify() }
      releaseStatusWaiters()
    }).catch(() => {
      // Whoever waits stops waiting.
      if (disposed || generation !== refreshGeneration) return
      if (!statusKnown) statusGaveUp = true
      releaseStatusWaiters()
      const retryInMs = STATUS_RETRY_DELAYS_MS[statusFailures]
      statusFailures += 1
      if (statusFailures === STATUS_RETRY_DELAYS_MS.length) notify() // the list of voices just became empty
      if (!statusKnown && retryInMs !== undefined && statusRetry === null) {
        statusRetry = clock.setTimeout(() => { statusRetry = null; if (!disposed && !statusKnown && statusController === null) refresh(true) }, retryInMs)
      }
    }).finally(() => {
      if (statusController === controller) statusController = null
    })
  }
  const unsubscribeNatural = natural.subscribe(notify)
  // The natural voice was installed or removed in this window: read at once.
  const refreshOnChange = () => { statusFailures = 0; refresh(true) }
  browser.addEventListener?.(CODEVALANCHE_NATURAL_VOICES_CHANGED_EVENT, refreshOnChange)
  refresh()

  // The voices on offer. Until "is it installed?" has an answer the list is the
  // natural voice's own: voice mode reads an empty list as "this computer has
  // no voice" and would settle a first reply as unspoken while the answer is
  // on its way. Once the answer is "not installed", or three reads in a row
  // have failed (a page with no app behind it), the list is empty.
  const naturalVoices = () => installed || (!statusKnown && statusFailures < STATUS_RETRY_DELAYS_MS.length) ? natural.listVoices() : []
  type Route = "chosen" | "auto" | "language" | "missing" | "wait"
  type Routed = Exclude<Route, "wait">
  const route = (request: { readonly voiceURI: string | null; readonly languageTag: string | null }): Route => {
    // An explicit timbre can be used before status is known, in a language the model speaks.
    const supported = isCodevalancheNaturalVoiceLanguage(normalizeCodevalancheVoiceLanguageTag(request.languageTag))
    if (request.languageTag && !supported) return "language"
    if (request.voiceURI?.startsWith(NATURAL_PREFIX)) return !installed && statusKnown ? "missing" : "chosen"
    // The natural voice reads every language it speaks (Romanian as Romanian);
    // a reply in any other language is not read aloud.
    if (!supported) return "language"
    // A stored SYSTEM voice (and the old "systemVoiceChosen" flag) dates from
    // when there was one to choose: it counts as "no choice". The stored
    // setting stays on disk untouched (a migration never loses a setting).
    if (installed) return "auto"
    return statusKnown || statusGaveUp || disposed ? "missing" : "wait"
  }
  const unreadReason = (kind: "language" | "missing") => kind === "language" ? CODEVALANCHE_VOICE_UNREAD_LANGUAGE : CODEVALANCHE_VOICE_UNREAD_MISSING
  const autoVoiceURI = toCodevalancheVoiceHostVoiceURI("local:F1")
  const resumeChunk = (request: { readonly startChunk?: number }) => Math.max(0, Math.floor(request.startChunk ?? 0))

  /**
   * The natural voice, chosen or not.
   *
   * Until 11 Nov 2026 a reply it could not finish was handed to the system
   * voice (see the head of this function). Now what it could not say after
   * its own second try stays on screen, the outcome is `failed`, and voice
   * mode shows its notice with "Retry speech". A reply already heard whole is
   * finished.
   */
  const speakNatural = (request: CodevalancheVoiceSpeechStreamRequest, voiceURI: string): CodevalancheVoiceSpeechStream => {
    reportCodevalancheStudioVoiceRead({ voice: "natural", chars: null })
    const played: string[] = []
    const stream = natural.speakStream!({
      ...request,
      voiceURI,
      onPlaybackProgress: progress => {
        if (progress.state === "completed") played.push(progress.text)
        request.onPlaybackProgress?.(progress)
      },
    })
    const sentences: string[] = []
    let cancelled = false
    let appended!: () => void
    const allAppended = new Promise<void>(resolve => { appended = resolve })
    const session = { cancel() { cancelled = true; appended() } }
    bufferedSessions.add(session)
    return {
      append(sentence: string) { sentences.push(sentence); stream.append(sentence) },
      finish() { appended(); stream.finish() },
      outcome: stream.outcome.then(async outcome => {
        if (outcome.kind === "failed") {
          await allAppended
          if (!cancelled) {
            const rest = unheardCodevalancheVoiceText(sentences, played)
            // main.log keeps what was left unread and why, as it kept which voice read.
            if (rest) reportCodevalancheStudioVoiceRead({ voice: "none", chars: rest.length, reason: outcome.error })
            else outcome = { kind: "finished" }
          }
        }
        bufferedSessions.delete(session)
        return outcome
      }),
    }
  }

  const openStream = (kind: Routed, request: CodevalancheVoiceSpeechStreamRequest): CodevalancheVoiceSpeechStream => {
    if (kind === "language" || kind === "missing") return unreadStream(unreadReason(kind), bufferedSessions)
    return speakNatural(request, kind === "auto" ? autoVoiceURI : request.voiceURI!)
  }
  const speakRouted = (kind: Routed, request: CodevalancheVoiceSpeechRequest): Promise<CodevalancheVoiceSpeechOutcome> => {
    if (kind === "language" || kind === "missing") return Promise.resolve(unread(unreadReason(kind), request.text.length))
    const stream = speakNatural(request, kind === "auto" ? autoVoiceURI : request.voiceURI!)
    stream.append(request.text)
    stream.finish()
    return stream.outcome
  }
  /**
   * Waits (at most the cap) for the status, then starts the reply on the route
   * that answer gives. Stop while waiting settles it `cancelled` at the chunk
   * it was asked to start from; a newer reply replaces it, as a new reply
   * replaces the playing one.
   */
  const afterStatus = (request: { readonly voiceURI: string | null; readonly languageTag: string | null; readonly startChunk?: number },
    start: (kind: Routed) => void, cancelled: (outcome: CodevalancheVoiceSpeechOutcome) => void) => {
    let done = false
    const session = {
      cancel() {
        if (done) return
        done = true
        bufferedSessions.delete(session)
        if (waiting === session) waiting = null
        cancelled({ kind: "cancelled", nextChunk: resumeChunk(request) })
      },
    }
    bufferedSessions.add(session)
    waiting = session
    void waitForStatus(CODEVALANCHE_NATURAL_VOICE_STATUS_WAIT_MS).then(() => {
      if (done || disposed) return
      // The read this reply waited for failed, or never left: asked once more, directly, before the reply is given up.
      askStatusAgain()
      if (route(request) === "wait") return waitForStatus(CODEVALANCHE_NATURAL_VOICE_STATUS_WAIT_MS)
    }).then(() => {
      if (done) return
      if (disposed) { session.cancel(); return }
      done = true
      bufferedSessions.delete(session)
      if (waiting === session) waiting = null
      const kind = route(request)
      start(kind === "wait" ? "missing" : kind)
    })
  }

  return {
    listVoices: () => naturalVoices(),
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    speak(request) {
      cancelWaiting()
      askStatusAgain()
      const kind = route(request)
      if (kind !== "wait") return speakRouted(kind, request)
      return new Promise(resolve => afterStatus(request, routed => { void speakRouted(routed, request).then(resolve) }, resolve))
    },
    speakStream(request) {
      cancelWaiting()
      askStatusAgain()
      const kind = route(request)
      if (kind !== "wait") return openStream(kind, request)
      const sentences: string[] = []
      let finished = false
      let live: CodevalancheVoiceSpeechStream | null = null
      let resolve!: (outcome: CodevalancheVoiceSpeechOutcome) => void
      const outcome = new Promise<CodevalancheVoiceSpeechOutcome>(settle => { resolve = settle })
      afterStatus(request, routed => {
        const opened = openStream(routed, request)
        live = opened
        for (const sentence of sentences) opened.append(sentence)
        if (finished) opened.finish()
        void opened.outcome.then(resolve)
      }, resolve)
      return {
        outcome,
        append(sentence: string) { if (live) live.append(sentence); else if (!finished) sentences.push(sentence) },
        finish() { if (live) live.finish(); else finished = true },
      }
    },
    setGain(gain, rampMs) { natural.setGain?.(gain, rampMs) },
    readOutputLevel: () => natural.readOutputLevel?.() ?? null,
    readOutputReference: () => natural.readOutputReference?.() ?? null,
    // Voice mode calls this the moment it starts (and every 45 s): the status
    // may not be known yet, so warming waits for it instead of doing nothing.
    warm(outputSession) {
      if (disposed || outputSession?.aborted) return
      // Voice mode is starting (or still running): the moment to ask again, before the first reply needs the answer.
      askStatusAgain(true)
      void (!statusKnown && !statusGaveUp ? waitForStatus(null) : waitForStatusRead()).then(() => {
        if (!installed || disposed || outputSession?.aborted) return
        if (outputSession) playback.warm?.(outputSession)
        return warmCodevalancheNaturalVoice(fetchScope, { signal: outputSession })
      }).catch(() => { /* warming is best effort: the next reply loads it */ })
    },
    async prepareCue(request) {
      askStatusAgain()
      let kind = route(request)
      if (kind === "wait") {
        await waitForStatus(CODEVALANCHE_NATURAL_VOICE_STATUS_WAIT_MS)
        kind = route(request)
      }
      if (disposed) return null
      // No natural voice for this cue: no cue. Voice mode carries on without its short sounds.
      if (kind !== "auto" && kind !== "chosen") return null
      return natural.prepareCue!(kind === "auto" ? { ...request, voiceURI: autoVoiceURI } : request)
    },
    cancel() { for (const session of [...bufferedSessions]) session.cancel(); natural.cancel() },
    dispose() {
      disposed = true
      refreshGeneration++
      statusController?.abort()
      if (statusRetry !== null) { clock.clearTimeout(statusRetry); statusRetry = null }
      browser.removeEventListener?.(CODEVALANCHE_NATURAL_VOICES_CHANGED_EVENT, refreshOnChange)
      unsubscribeNatural(); listeners.clear()
      for (const session of [...bufferedSessions]) session.cancel()
      releaseStatusWaiters()
      natural.dispose()
    },
  }
}

/**
 * What the system voice still has to read after the natural voice failed:
 * the words after the chunks already heard. When the heard chunks are not a
 * plain prefix (a resumed reply), the whole text — as before.
 */
export function unheardCodevalancheVoiceText(sentences: readonly string[], heard: readonly string[]): string {
  const words = sentences.join(" ").split(/\s+/u).filter(Boolean)
  const spoken = heard.join(" ").split(/\s+/u).filter(Boolean)
  if (spoken.length > words.length || spoken.some((word, index) => word !== words[index])) return words.join(" ")
  return words.slice(spoken.length).join(" ")
}

