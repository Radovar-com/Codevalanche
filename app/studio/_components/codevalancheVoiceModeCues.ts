"use client"

/**
 * Voice mode's own short sentences (hands-free stage 2, 22 Oct 2026): the
 * acknowledgement said the instant a turn ends and, while the agent works on
 * something long, what it is doing ("Looking it up online", "Running a
 * command"): first after 8 s, again when the work changes, at least 15 s
 * apart and three times a turn at most (owner, 30 Oct 2026: a long silence
 * read as a dead line). Work with no sentence of its own gets "still
 * working" once, after 15 s.
 *
 * SOONER WHEN THE AGENT WORKS IN SILENCE (owner, 11 Nov 2026: "as close as it
 * gets to a live conversation"). The agent is asked to say what it is about
 * to do before it uses a tool; in his conversation of that morning it did so
 * in eight turns of eleven, and in the other three he heard nothing for 5 to
 * 11 s after the acknowledgement. When a turn's first tool is already running
 * and the agent has said nothing yet, what it is doing is said after 2.5 s
 * instead of 8. Once the agent has spoken in the turn, the old pace holds:
 * it has just said what it is doing.
 *
 * AN AGENT THAT THINKS IS SAID TO BE THINKING (owner, 11 Nov 2026: "a decent
 * experience is the agent answering 'give me a moment, I'm thinking' ... the
 * agent is never limited"). A turn heard by voice used to be sent on "low"
 * thinking so that the first word came fast; the agent now thinks as hard as
 * the person chose, which on a high setting is many seconds before its first
 * word. When four seconds have passed, the agent has said nothing in the turn
 * and is not in a tool (it is thinking, or the harness does not say what it
 * is doing), voice mode says so. A reply that arrives sooner is simply said.
 *
 * AND ONCE MORE WHEN THE SAME WORK GOES ON. "Running a command" and then a
 * minute of nothing (a build, a test run) read as a dead line again: "still
 * working" used to be said only in a turn where nothing else had been. It is
 * now said once per turn 15 s after the last sentence, whatever that was.
 *
 * PREPARED AHEAD. Synthesis takes longer than the second an acknowledgement
 * has, so every cue is synthesized when the session starts — in the language
 * the person last spoke (the last conversation's, else the UI's, before they
 * have said anything) and with the voice that reads replies — and again when
 * the spoken language changes.
 *
 * READY ONE BY ONE, AND NEVER IN THE OLD LANGUAGE (11 Nov 2026). The ten
 * sentences are synthesized one after another, about a second and a half in
 * all, and were offered only once all ten existed: a first turn shorter than
 * that got no acknowledgement, and after a change of language the next turn
 * was still acknowledged in the old one ("Got it." to a Romanian sentence).
 * Each sentence is now offered the moment it exists, the acknowledgements
 * first, and the sentences of another language are dropped the moment the
 * language changes: no acknowledgement is better than one in the wrong
 * language.
 *
 * THE MACHINE WAITS FOR IT. The turn's words are held while a cue plays and go
 * out when it ends or someone talks over it (`codevalancheVoiceConversation.ts`),
 * so every cue that was asked for is answered with `cue-started`/`cue-ended`,
 * or with `cue-ended` alone when it cannot play.
 */

import type { CodevalancheVoiceConversationEvent, CodevalancheVoiceConversationState, CodevalancheVoiceTurnSubmission } from "../../../lib/codevalanche/voice/codevalancheVoiceConversation.ts"
import type { CodevalancheVoiceCue, CodevalancheVoiceSpeaker } from "../../../lib/codevalanche/voice/codevalancheVoiceSpeechSynthesis.ts"
import { readCodevalancheStudioFormattingLocale } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { CODEVALANCHE_VOICE_FRAME_MS } from "../../../lib/codevalanche/voice/codevalancheVoiceAudioFrames.ts"
import {
  CODEVALANCHE_VOICE_PROGRESS_KINDS,
  preloadCodevalancheVoiceSpokenPhrases,
  resolveCodevalancheVoiceCuePhrases,
  type CodevalancheVoiceProgressKind,
} from "./codevalancheVoiceSpokenPhrases.ts"

/** "Still working, I'll tell you when I'm done" — once per turn, after this long. */
export const CODEVALANCHE_VOICE_STILL_WORKING_MS = 15_000
/** The first "what I'm doing" sentence, after this long; then at least the gap apart, at most so many a turn. */
export const CODEVALANCHE_VOICE_PROGRESS_FIRST_MS = 8_000
/** The same sentence, this soon, when the agent is in a tool and has not said a word in this turn. */
export const CODEVALANCHE_VOICE_PROGRESS_SILENT_TOOL_MS = 2_500
/** "I'm thinking", this soon, when the agent has not said a word in this turn and is not in a tool. */
export const CODEVALANCHE_VOICE_PROGRESS_THINKING_MS = 4_000
export const CODEVALANCHE_VOICE_PROGRESS_GAP_MS = 15_000
export const CODEVALANCHE_VOICE_PROGRESS_MAX_PER_TURN = 3

/**
 * The agent's current step as one of the kinds hands-free can say. Only the
 * kind: what a step is about (a path, a command) is on screen, never read.
 */
export function classifyCodevalancheVoiceProgress(
  activity: { readonly kind?: string | null; readonly toolName?: string | null } | null | undefined,
): CodevalancheVoiceProgressKind | null {
  switch (activity?.kind) {
    case "read": case "search": return "reading"
    case "edit": case "write": return "editing"
    case "run": case "check": return "running"
    case "fetch": case "web_search": return "web"
    case "browser": return "browser"
    case "thinking": return "thinking"
    case "tool": return /(?:^|__)(?:browser|preview)_/u.test(activity.toolName ?? "") ? "browser" : null
    default: return null
  }
}

/** Barge-in lowers the reply to this gain within the duck ramp, and restores it slower. */
export const CODEVALANCHE_VOICE_DUCK_GAIN = 0.3
export const CODEVALANCHE_VOICE_DUCK_RAMP_MS = 50
export const CODEVALANCHE_VOICE_RESTORE_RAMP_MS = 150

export type CodevalancheVoiceModeCuePorts = {
  speaker(): CodevalancheVoiceSpeaker | null
  preferences(): { readonly voiceURI: string | null; readonly rate: number; readonly muted: boolean }
  language(): string | null
  generation(): number
  turn(): number
  state(): CodevalancheVoiceConversationState
  dispatch(event: CodevalancheVoiceConversationEvent): void
  trace(kind: string, detail: Readonly<Record<string, string | number | boolean | null>>): void
  setTimeout(run: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  /** Milliseconds, for spacing the progress sentences. Absent, `Date.now`. */
  now?(): number
}

type PreparedCues = {
  readonly key: string
  readonly languageTag: string
  readonly generation: number
  readonly speaker: CodevalancheVoiceSpeaker
  /** Every sentence was synthesized; false while they are still being made, one by one. */
  readonly complete: boolean
  readonly acknowledgements: readonly CodevalancheVoiceCue[]
  readonly stillWorking: CodevalancheVoiceCue | null
  readonly progress: Readonly<Partial<Record<CodevalancheVoiceProgressKind, CodevalancheVoiceCue>>>
}

export type CodevalancheVoiceModeCues = ReturnType<typeof createCodevalancheVoiceModeCues>

export function createCodevalancheVoiceModeCues(ports: CodevalancheVoiceModeCuePorts) {
  let prepared: PreparedCues | null = null
  // A later reading of the same utterance can return to its original language.
  // Retain only the acknowledgements of the last language, scoped to this voice and session.
  let previous: Pick<PreparedCues, "key" | "speaker" | "generation" | "acknowledgements"> | null = null
  let preparing: { key: string; generation: number } | null = null
  let active: { cue: CodevalancheVoiceCue; started: boolean; previewLanguage?: string; submission?: CodevalancheVoiceTurnSubmission } | null = null
  const acknowledged = new WeakSet<CodevalancheVoiceTurnSubmission>()
  let waiting: { submission: CodevalancheVoiceTurnSubmission; generation: number; language: string; decoding?: boolean } | null = null
  const language = () => ports.language() ?? readCodevalancheStudioFormattingLocale()
  let lastAcknowledgement: CodevalancheVoiceCue | null = null
  let stillWorkingTimer: unknown = null
  let progressTimer: unknown = null
  let silentToolTimer: unknown = null
  let thinkingTimer: unknown = null
  const now = () => ports.now?.() ?? Date.now()
  // The turn being worked on: since when, what it is doing, what was said, and whether the agent has spoken in it.
  let work: { since: number; kind: CodevalancheVoiceProgressKind | null; said: number; lastAt: number; lastKind: CodevalancheVoiceProgressKind | null; stillSaid: boolean; agentSpoke: boolean } | null = null
  let currentKind: CodevalancheVoiceProgressKind | null = null

  const stop = () => {
    const playback = active
    active = null
    waiting = null
    if (playback && !playback.started && playback.submission) acknowledged.delete(playback.submission)
    playback?.cue.stop()
  }

  const takeAcknowledgement = (audibleAfterMs?: number): CodevalancheVoiceCue | null => {
    if (prepared?.languageTag !== language()) return null
    const acknowledgements = prepared?.acknowledgements ?? []
    if (acknowledgements.length === 0) return null
    const first = lastAcknowledgement ? (acknowledgements.indexOf(lastAcknowledgement) + 1) % acknowledgements.length : 0
    const rotation = [...acknowledgements.slice(first), ...acknowledgements.slice(0, first)]
      .filter(cue => audibleAfterMs === undefined || cue.schedulesAudibleOnset)
    if (!rotation.length) return null
    const choices = rotation.length > 1 ? rotation.filter(cue => cue !== lastAcknowledgement) : rotation
    const delay = (cue: CodevalancheVoiceCue) => {
      const attack = cue.attack
      return attack ? Math.max(0, (audibleAfterMs ?? 0) - attack.firstSoundMs) + attack.firstWordMs : Infinity
    }
    const best = Math.min(...choices.map(delay))
    // Keep the rotation for words within a microphone frame of the quickest.
    return choices.find(candidate => delay(candidate) <= best + CODEVALANCHE_VOICE_FRAME_MS) ?? rotation[0]!
  }

  /** Plays the cue the machine is expecting, or tells it none is coming. */
  const play = (cue: CodevalancheVoiceCue | null, markAcknowledgement: boolean, submission?: CodevalancheVoiceTurnSubmission, audibleAfterMs?: number) => {
    const generation = ports.generation()
    if (!cue || ports.preferences().muted) {
      ports.dispatch({ kind: "cue-ended" })
      return
    }
    stop()
    const playback = { cue, started: false, submission, previewLanguage: audibleAfterMs === undefined ? undefined : language() }
    active = playback
    if (submission) acknowledged.add(submission)
    const turn = submission?.turn ?? ports.turn()
    void cue.play({
      audibleAfterMs,
      onStarted: () => {
        if (active !== playback || playback.started || generation !== ports.generation()) return
        playback.started = true
        if (markAcknowledgement) {
          lastAcknowledgement = cue
          ports.trace("ack_audio_start", { turn })
        }
        ports.dispatch({ kind: "cue-started" })
      },
    }).then((result) => {
      if (active !== playback) return
      active = null
      if (submission && !playback.started) acknowledged.delete(submission)
      if (generation !== ports.generation()) return
      if (markAcknowledgement && result === "ended") lastAcknowledgement = cue
      if (result === "failed") ports.trace("cue-failed", { turn })
      ports.dispatch({ kind: "cue-ended" })
    })
  }

  const canScheduleAcknowledgement = () => {
    const cues = prepared?.acknowledgements
    return Boolean(!active && !ports.preferences().muted && ports.language() && prepared?.languageTag === language()
      && cues?.some(cue => cue.schedulesAudibleOnset))
  }

  /** A cue outside the turn's end: asked for, then played if the machine took it. */
  const request = (kind: "acknowledgement" | "stillWorking" | CodevalancheVoiceProgressKind, submission?: CodevalancheVoiceTurnSubmission) => {
    if (submission && acknowledged.has(submission)) return true
    if (ports.preferences().muted) return false
    const state = ports.state()
    if (state.utterance || (state.cue ?? "none") !== "none" || state.phase === "speaking" || state.phase === "idle") return false
    const ack = kind === "acknowledgement"
    if (ack && (!prepared?.acknowledgements.length || prepared.languageTag !== language())) {
      if (submission) waiting = { submission, generation: ports.generation(), language: language() }
      return false
    }
    const cue = ack ? null : kind === "stillWorking" ? prepared?.stillWorking : prepared?.progress[kind]
    if (!ack && !cue) return false
    ports.dispatch({ kind: "cue-requested" })
    if (ports.state().cue !== "expected") return false
    play(ack ? takeAcknowledgement() : cue ?? null, ack, submission)
    return true
  }

  /** Says what the agent is doing, when the turn is quiet and it is time to. */
  const sayProgress = () => {
    const turn = work
    if (!turn) return
    const state = ports.state()
    if (state.phase !== "thinking" || state.utterance || (state.cue ?? "none") !== "none") return
    const at = now()
    // Nothing said yet in this turn and no step named: the agent is thinking before its first word.
    const kind = turn.kind ?? (!turn.agentSpoke && turn.said === 0 ? "thinking" : null)
    // With nothing said yet in this turn the first sentence comes early: in a tool after 2.5 s, thinking after 4 s.
    const firstMs = turn.agentSpoke || !kind || !prepared?.progress[kind] ? CODEVALANCHE_VOICE_PROGRESS_FIRST_MS
      : kind === "thinking" ? CODEVALANCHE_VOICE_PROGRESS_THINKING_MS : CODEVALANCHE_VOICE_PROGRESS_SILENT_TOOL_MS
    if (at - turn.since < firstMs || turn.said >= CODEVALANCHE_VOICE_PROGRESS_MAX_PER_TURN) return
    if (turn.said > 0 && at - turn.lastAt < CODEVALANCHE_VOICE_PROGRESS_GAP_MS) return
    if (kind && kind !== turn.lastKind && prepared?.progress[kind]) {
      if (!request(kind)) return
      turn.lastKind = kind
    } else if (!turn.stillSaid && at - (turn.said > 0 ? turn.lastAt : turn.since) >= CODEVALANCHE_VOICE_STILL_WORKING_MS) {
      if (!request("stillWorking")) return
      turn.stillSaid = true
    } else return
    turn.said += 1
    turn.lastAt = at
    // The same work may go on for a long time: one more look, 15 s from now.
    if (!turn.stillSaid) {
      if (stillWorkingTimer !== null) ports.clearTimeout(stillWorkingTimer)
      stillWorkingTimer = ports.setTimeout(() => { stillWorkingTimer = null; sayProgress() }, CODEVALANCHE_VOICE_STILL_WORKING_MS)
    }
  }

  // Local synthesis is serial. Leave its next slot open for the answer
  // instead of rendering alternate acknowledgements ahead of it. A slow
  // run still needs its progress cues, so resume before the first tool cue.
  let reserved: { ready: Promise<void>; resume(): void; timer: unknown } | null = null
  const resumePreparation = () => {
    if (!reserved) return
    const previous = reserved
    reserved = null
    ports.clearTimeout(previous.timer)
    previous.resume()
  }
  const reserveFirstSentence = () => {
    if (!preparing || reserved) return
    let resume!: () => void
    const ready = new Promise<void>(resolve => { resume = resolve })
    reserved = { ready, resume, timer: ports.setTimeout(resumePreparation, 1500) }
  }

  const clearStillWorking = () => {
    if (stillWorkingTimer !== null) ports.clearTimeout(stillWorkingTimer)
    if (progressTimer !== null) ports.clearTimeout(progressTimer)
    if (silentToolTimer !== null) ports.clearTimeout(silentToolTimer)
    if (thinkingTimer !== null) ports.clearTimeout(thinkingTimer)
    stillWorkingTimer = null
    progressTimer = null
    silentToolTimer = null
    thinkingTimer = null
    work = null
  }

  return {
    prepare() {
      const speaker = ports.speaker()
      const { voiceURI, rate, muted } = ports.preferences()
      if (!speaker?.prepareCue || muted) return
      const languageTag = language()
      // Which voices the speaker has is part of the key: cues made with the system voice before the natural one
      // was known are made again with it (they stayed in the system voice for the whole conversation).
      const voices = speaker.listVoices().map(voice => voice.voiceURI)
      const key = JSON.stringify([voiceURI, rate, languageTag, voices])
      const generation = ports.generation()
      if (active?.previewLanguage && active.previewLanguage !== languageTag) {
        stop()
        ports.dispatch({ kind: "cue-ended" })
      }
      if (preparing?.key === key && preparing.generation === generation) return
      // Already whole: nothing to make (and whatever else was being made is no longer wanted).
      if (prepared?.key === key && prepared.speaker === speaker && prepared.generation === generation && prepared.complete) { preparing = null; return }
      const batch = { key, generation }
      preparing = batch
      const restored = previous?.key === key && previous.generation === generation && previous.speaker === speaker ? previous : null
      if (prepared && prepared.languageTag !== languageTag && prepared.generation === generation && prepared.speaker === speaker
        && prepared.acknowledgements.length > 0 && prepared.acknowledgements.length === resolveCodevalancheVoiceCuePhrases(prepared.languageTag).acknowledgements.length) {
        previous = { key: prepared.key, generation, speaker, acknowledgements: prepared.acknowledgements }
      } else if (restored || previous?.generation !== generation || previous?.speaker !== speaker) previous = null
      const initial: PreparedCues = { key, languageTag, generation, speaker, complete: false,
        acknowledgements: restored?.acknowledgements ?? [], stillWorking: null, progress: {} }
      if (restored || prepared?.key !== key || prepared.speaker !== speaker || prepared.generation !== generation) prepared = initial
      const current = () => preparing === batch && ports.generation() === generation && ports.speaker() === speaker && !ports.preferences().muted
      void preloadCodevalancheVoiceSpokenPhrases(languageTag).then(async () => {
        if (!current()) return null
        const phrases = resolveCodevalancheVoiceCuePhrases(languageTag)
        const synthesize = async (text: string, acknowledgement = false) => {
          if (!text) return null
          if (!acknowledgement || next.acknowledgements.length > 0) {
            while (current() && reserved) await reserved.ready
          }
          return current() ? speaker.prepareCue!({ text, voiceURI, languageTag, rate, acknowledgement }) : null
        }
        // One at a time: the natural voice synthesizes serially anyway and
        // refuses a fifth waiting request, so asking for all six at once lost
        // cues (stage 5 found it once Romanian moved to the natural voice).
        // Each is offered the moment it exists; the acknowledgements come first.
        let next = initial
        const offer = (change: Partial<PreparedCues>) => {
          if (!current()) return
          prepared = next = { ...next, ...change }
          if (waiting && next.acknowledgements.length) {
            const accept = waiting
            waiting = null
            if (accept.generation === ports.generation() && accept.language === languageTag
              && (!accept.decoding || ports.state().phase === "transcribing")) request("acknowledgement", accept.submission)
          }
        }
        for (const text of phrases.acknowledgements.slice(initial.acknowledgements.length)) {
          const cue = await synthesize(text, true)
          if (!current()) return null
          if (cue) offer({ acknowledgements: [...next.acknowledgements, cue] })
        }
        const stillWorking = await synthesize(phrases.stillWorking)
        if (!current()) return null
        offer({ stillWorking })
        for (const kind of CODEVALANCHE_VOICE_PROGRESS_KINDS) {
          const cue = await synthesize(phrases.progress[kind])
          if (!current()) return null
          if (cue) offer({ progress: { ...next.progress, [kind]: cue } })
        }
        return next
      }).then((made) => {
        if (!made || !current()) return
        prepared = { ...made, complete: true }
        ports.trace("cues-ready", { acknowledgements: made.acknowledgements.length })
      }).catch(() => {}).finally(() => {
        if (preparing === batch) preparing = null
      })
    },
    /** The turn ended: say the acknowledgement now (or, for an agent already working, nothing yet). */
    acknowledge(runActive: boolean, submission?: CodevalancheVoiceTurnSubmission) {
      if (submission && acknowledged.has(submission)) {
        if (active?.submission !== submission) ports.dispatch({ kind: "cue-ended" })
        else if (active.started && ports.state().cue === "expected") ports.dispatch({ kind: "cue-started" })
        return
      }
      const cue = runActive ? null : takeAcknowledgement()
      // The first acknowledgement in a newly detected language can finish
      // loading during transcription. Offer it then, without delaying admission.
      if (!cue && !runActive && submission && preparing && !ports.preferences().muted) {
        waiting = { submission, generation: ports.generation(), language: language(), decoding: true }
      }
      play(cue, true, submission)
    },
    canScheduleAcknowledgement,
    previewAcknowledgement(audibleAfterMs: number, submission?: CodevalancheVoiceTurnSubmission) {
      const state = ports.state()
      if (!canScheduleAcknowledgement() || !Number.isFinite(audibleAfterMs) || audibleAfterMs < 0
        || state.phase !== "listening" || !state.utterance || state.runActive || state.awaitingRun
        || (submission && acknowledged.has(submission))) return false
      if ((state.cue ?? "none") === "none") ports.dispatch({ kind: "cue-requested" })
      if (ports.state().cue !== "expected") return false
      play(takeAcknowledgement(audibleAfterMs), true, submission, audibleAfterMs)
      return true
    },
    request,
    stop,
    /**
     * A turn went to the agent: what it does is said after 8 s (after 2.5 s when it is in a tool and has said
     * nothing yet, after 4 s when it is thinking and has said nothing yet), "still working" after 15 s if nothing
     * else can be. `agentSpoke`: the agent has just said what it will do, and the work goes on.
     */
    scheduleStillWorking(agentSpoke = false) {
      clearStillWorking()
      work = { since: now(), kind: currentKind, said: 0, lastAt: 0, lastKind: null, stillSaid: false, agentSpoke }
      if (!agentSpoke) silentToolTimer = ports.setTimeout(() => { silentToolTimer = null; sayProgress() }, CODEVALANCHE_VOICE_PROGRESS_SILENT_TOOL_MS)
      if (!agentSpoke) thinkingTimer = ports.setTimeout(() => { thinkingTimer = null; sayProgress() }, CODEVALANCHE_VOICE_PROGRESS_THINKING_MS)
      progressTimer = ports.setTimeout(() => { progressTimer = null; sayProgress() }, CODEVALANCHE_VOICE_PROGRESS_FIRST_MS)
      stillWorkingTimer = ports.setTimeout(() => { stillWorkingTimer = null; sayProgress() }, CODEVALANCHE_VOICE_STILL_WORKING_MS)
    },
    /** The agent's current step changed (`classifyCodevalancheVoiceProgress`). */
    noteActivity(kind: CodevalancheVoiceProgressKind | null) {
      currentKind = kind
      if (!work) return
      work.kind = kind
      sayProgress()
    },
    clearStillWorking,
    reserveFirstSentence,
    resumePreparation,
    dispose() {
      resumePreparation()
      lastAcknowledgement = null
      preparing = null
      previous = null
      prepared = null
      clearStillWorking()
      stop()
    },
  }
}
