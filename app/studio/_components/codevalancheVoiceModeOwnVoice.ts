/**
 * Hands-free voice mode: the side of "listen to the person, not to the room"
 * that touches the world (`lib/codevalanche/voice/codevalancheVoiceOwnVoice.ts`
 * holds the rule and the numbers).
 *
 * The turn machine asks, at every look at the words so far, whose voice the
 * open utterance is (`check-voice`), and, while another voice is around, whose
 * voice is talking over a reply. This asks the native side for the voice of
 * those seconds, compares it with the voice learned in this voice
 * conversation, and answers with `voice-checked`. The learned voice lives
 * here, in memory, tied to the one microphone stream it was learned from: a
 * new start of voice mode opens a new stream and learns again, and nothing is
 * ever written anywhere.
 *
 * "That was my voice" (`relearn-voice`): the voice last left out becomes the
 * person's, confirmed by their own word. With none kept, what was learned is
 * forgotten and the next clean sentence is theirs.
 *
 * One question at a time. A look that arrives while the last one is still
 * being answered waits, and only the newest waits: it covers the older one.
 * Talking over a reply is the exception that does not wait behind a pause's
 * question: its answer decides whether the reply stops.
 */

import {
  isCodevalancheOwnVoiceFaint,
  judgeCodevalancheOwnVoice,
  type CodevalancheOwnVoiceProfile,
  type CodevalancheVoiceOwnVoiceEffect,
  type CodevalancheVoiceOwnVoiceEvent,
  type CodevalancheVoiceprint,
} from "../../../lib/codevalanche/voice/codevalancheVoiceOwnVoice.ts"
import { reportCodevalancheStudioOwnVoice } from "./codevalancheStudioPageHeartbeatModel.ts"

export { reduceCodevalancheVoiceOwnVoiceTurns } from "../../../lib/codevalanche/voice/codevalancheVoiceOwnVoice.ts"

/** The microphone stream's native listener, as far as this needs it. */
export type CodevalancheVoiceprintSource = { voiceprint(milliseconds: number): Promise<CodevalancheVoiceprint | null> }

type Check = Extract<CodevalancheVoiceOwnVoiceEffect, { kind: "check-voice" }>
type Trace = { record(kind: string, detail: Readonly<Record<string, string | number | boolean | null>>): void }

type Session = {
  profile: CodevalancheOwnVoiceProfile | null
  asking: boolean
  waiting: Check | null
  checks: number
  /** The lowest similarity a turn of the person's own got so far: where the bar could have cut them. */
  lowestKept: number | null
  reportedAt: number
  /** The voice last found to be another's: what "that was my voice" is about. */
  lastOther: CodevalancheVoiceprint | null
  /** The person asked to be learned again: the next clean sentence is theirs at once. */
  intentional: boolean
  /** How many times the person said a voice left out was theirs: where the bar cut them. */
  corrections: number
}

const sessions = new WeakMap<object, Session>()
/** Versioned storage key for a confirmed own-voice profile across hands-free sessions. */
export const CODEVALANCHE_OWN_VOICE_PROFILE_STORAGE_KEY = "codevalanche.voice.ownVoiceProfile.v1"
/** How often an ordinary verdict goes to the log; an utterance left out and the learning always do. */
const REPORT_EVERY_MS = 20_000
const VERDICT_NUMBER = { own: 1, unsure: 0, other: -1 } as const

type OwnVoiceStorageScope = { localStorage?: Pick<Storage, "getItem" | "setItem" | "removeItem"> | null }

function resolveOwnVoiceStorage(scope: unknown): Pick<Storage, "getItem" | "setItem" | "removeItem"> | null {
  try {
    const candidate = (scope ?? (typeof window === "undefined" ? null : window)) as OwnVoiceStorageScope | null
    return candidate?.localStorage ?? null
  } catch {
    return null
  }
}

export function readPersistedCodevalancheOwnVoiceProfile(scope: unknown = undefined): CodevalancheOwnVoiceProfile | null {
  const storage = resolveOwnVoiceStorage(scope)
  if (!storage) return null
  try {
    const raw = storage.getItem(CODEVALANCHE_OWN_VOICE_PROFILE_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== "object" || parsed.confirmed !== true) return null
    const sum = parsed.sum
    const sentences = parsed.sentences
    if (!Array.isArray(sum) || sum.length === 0 || sum.length > 2048 || !sum.every(v => typeof v === "number" && Number.isFinite(v))) return null
    if (typeof sentences !== "number" || !Number.isFinite(sentences) || sentences < 1) return null
    const level = typeof parsed.level === "number" && Number.isFinite(parsed.level) && parsed.level > 0 ? parsed.level : null
    return { sum, sentences: Math.round(sentences), confirmed: true, level, from: null }
  } catch {
    return null
  }
}

function writePersistedCodevalancheOwnVoiceProfile(scope: unknown, profile: CodevalancheOwnVoiceProfile | null): void {
  const storage = resolveOwnVoiceStorage(scope)
  if (!storage) return
  try {
    if (!profile || !profile.confirmed) {
      storage.removeItem(CODEVALANCHE_OWN_VOICE_PROFILE_STORAGE_KEY)
      return
    }
    storage.setItem(
      CODEVALANCHE_OWN_VOICE_PROFILE_STORAGE_KEY,
      JSON.stringify({ sum: profile.sum, sentences: profile.sentences, confirmed: true, level: profile.level ?? null }),
    )
  } catch {
    // Losing persistence is survivable; never interrupt the voice session.
  }
}

function sessionOf(source: object, scope: unknown): Session {
  let session = sessions.get(source)
  if (!session) {
    sessions.set(source, session = {
      profile: readPersistedCodevalancheOwnVoiceProfile(scope),
      asking: false, waiting: null, checks: 0, lowestKept: null, reportedAt: 0, lastOther: null, intentional: false, corrections: 0,
    })
  }
  return session
}

function ask(source: Partial<CodevalancheVoiceprintSource>, effect: Check, session: Session, dispatch: (event: CodevalancheVoiceOwnVoiceEvent) => void, trace: Trace, now: () => number, scope: unknown): Promise<void> {
  let answer: Promise<CodevalancheVoiceprint | null>
  try { answer = Promise.resolve(source.voiceprint!(effect.milliseconds)) } catch (error) { answer = Promise.reject(error) }
  const unsure = () => {
    // Talking over a reply waits on this answer: "cannot tell" is said at once, and the reply stops.
    if (effect.seq < 0) dispatch({ kind: "voice-checked", seq: effect.seq, verdict: "unsure", coveredSpeechFrames: effect.speechFrames })
  }
  return answer.then((print) => {
    if (!print) return unsure() // too little speech to tell, or no speaker model on this computer: the turn goes on as before
    const before = session.profile
    const judged = judgeCodevalancheOwnVoice(before, print, effect.enrol, session.intentional, effect.seq)
    session.profile = judged.profile
    if (judged.profile !== before && judged.profile?.confirmed) {
      writePersistedCodevalancheOwnVoiceProfile(scope, judged.profile)
    }
    session.checks += 1
    if (judged.profile?.confirmed) session.intentional = false
    // "That was my voice" is about an utterance that was left out, never about what was said over a reply.
    if (judged.verdict === "other") { if (effect.seq >= 0) session.lastOther = print }
    else if (judged.similarity !== null) session.lowestKept = Math.min(session.lowestKept ?? 1, judged.similarity)
    // The voice kept changed: a candidate appeared or gave way, it was confirmed, or it was learned a little better.
    const learned = judged.profile !== before
    const milestone = learned && (before === null || judged.profile === null || judged.profile.sentences === 1 || before.confirmed !== judged.profile.confirmed)
    const confirmed = judged.profile?.confirmed === true
    const similarity = judged.similarity === null ? null : Math.round(judged.similarity * 100)
    const level = typeof print.level === "number" && Number.isFinite(print.level) ? Math.round(print.level * 1000) : null
    trace.record("voice_checked", { seq: effect.seq, verdict: judged.verdict, similarity, speechMs: print.speechMs, learned, confirmed, level })
    // Always: the voice kept changing hands, an utterance left out, a reply stopped after its voice was checked. A
    // television talking over a reply is asked about every second; those go at the ordinary pace.
    const always = milestone || (judged.verdict === "other" ? effect.seq >= 0 : effect.seq < 0)
    if (always || now() - session.reportedAt >= REPORT_EVERY_MS) {
      session.reportedAt = now()
      // Numbers only: which way it went, how alike (0 to 100), on how much speech, how loud (0 to 1000), whether it
      // was about talking over a reply, the lowest a kept turn got, and how often the person had to correct it.
      reportCodevalancheStudioOwnVoice({
        verdict: VERDICT_NUMBER[judged.verdict], similarity, speechMs: print.speechMs, learned: learned ? 1 : 0, confirmed: confirmed ? 1 : 0,
        overReply: effect.seq < 0 ? 1 : 0, level, checks: session.checks, corrections: session.corrections,
        lowestKept: session.lowestKept === null ? null : Math.round(session.lowestKept * 100),
      })
    }
    dispatch({ kind: "voice-checked", seq: effect.seq, verdict: judged.verdict, coveredSpeechFrames: effect.speechFrames, level: print.level ?? null, faint: isCodevalancheOwnVoiceFaint(before, print.level) })
  }).catch(() => {
    // No answer is "not sure", and not sure is never a reason to ignore someone.
    unsure()
  })
}

export function checkCodevalancheVoiceModeOwnVoice(
  source: Partial<CodevalancheVoiceprintSource> | null,
  effect: CodevalancheVoiceOwnVoiceEffect,
  dispatch: (event: CodevalancheVoiceOwnVoiceEvent) => void,
  trace: Trace,
  now: () => number = Date.now,
  scope: unknown = undefined,
): void {
  // A listener that cannot say whose voice it heard (none, or one from before this existed) is not an error: the
  // question is dropped here, inside the frame that asked it, and every voice is heard as before.
  if (!source || typeof source.voiceprint !== "function") return
  const session = sessionOf(source, scope)
  if (effect.kind === "relearn-voice") {
    session.corrections += 1
    const theirs = session.lastOther
    // Their own word: that very voice is theirs. With none kept, start over, and the next clean sentence is.
    session.profile = theirs ? { sum: [...theirs.embedding], sentences: 1, confirmed: true, level: theirs.level ?? null } : null
    writePersistedCodevalancheOwnVoiceProfile(scope, session.profile)
    session.intentional = !theirs
    session.lastOther = null
    session.lowestKept = null
    trace.record("voice_relearned", { adopted: Boolean(theirs), corrections: session.corrections })
    reportCodevalancheStudioOwnVoice({ verdict: null, similarity: null, speechMs: theirs?.speechMs ?? null, learned: 1, confirmed: theirs ? 1 : 0, overReply: 0, level: null, checks: session.checks, corrections: session.corrections, lowestKept: null })
    return
  }
  // Talking over a reply: asked now, beside whatever is being answered. A reply waits on this one.
  if (effect.seq < 0) { void ask(source, effect, session, dispatch, trace, now, scope); return }
  if (session.asking) { session.waiting = effect; return }
  session.asking = true
  void ask(source, effect, session, dispatch, trace, now, scope).finally(() => {
    session.asking = false
    const next = session.waiting
    session.waiting = null
    if (next) checkCodevalancheVoiceModeOwnVoice(source, next, dispatch, trace, now, scope)
  })
}
