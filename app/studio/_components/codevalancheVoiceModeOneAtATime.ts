"use client"

/**
 * ONE VOICE CONVERSATION PER WINDOW (owner, 9 Nov 2026: "when conversations are
 * open side by side and one of them is in voice, the others must not show the
 * voice button at all, and their composer must behave normally").
 *
 * Every conversation on screen mounts its own composer, and so its own voice
 * mode: the conversation and each side chat beside it. Until this module they
 * knew nothing of each other, so the shortcut started (or stopped) all of them
 * at once, a second one could be started while the first was listening on the
 * same microphone, and a dictation in one composer was heard, and sent, by the
 * voice conversation in the other.
 *
 * Per-window voice ownership lives here, with React subscriptions for the
 * composer controls:
 *
 * - WHO HOLDS VOICE MODE. `useCodevalancheVoiceMode` claims it the moment it
 *   starts and releases it on every way out. The claim is synchronous, so two
 *   starts in the same tick cannot both win. A holder is a hook instance, not a
 *   conversation id: a new task that becomes a conversation keeps its hold.
 * - WHICH COMPOSER THE SHORTCUT MEANS while none holds it: the one the person is
 *   typing in, otherwise the first on screen (the conversation, before its side
 *   chats).
 * - WHETHER A DICTATION IS RECORDING anywhere, so the voice conversation stops
 *   hearing the microphone until that dictation ends.
 * - WHICH MESSAGE IS BEING READ ALOUD. Microphone starts and automatic voice
 *   output take priority. During hands-free listening the capture can read
 *   this playback's reference to filter out the speaker's own echo.
 */

import { useSyncExternalStore } from "react"

const listeners = new Set<() => void>()
function emit() { for (const listener of [...listeners]) listener() }
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

let holder: object | null = null
let voiceModeCanReadAloud: (() => boolean) | null = null

export type CodevalancheReadAloudSession = {
  stop(): void
  isPlaying(): boolean
  readOutputReference(): Float32Array | null
}

let readAloud: CodevalancheReadAloudSession | null = null
const dictationCaptures = new Set<object>()

/** Reserve the microphone before any live dictation frames can arrive. */
export function blockCodevalancheReadAloudForDictation(): () => void {
  const capture = {}
  dictationCaptures.add(capture)
  stopCodevalancheReadAloud()
  // Voice mode must wait even while the system is asking for permission.
  emit()
  return () => { if (dictationCaptures.delete(capture)) emit() }
}

export function claimCodevalancheReadAloud(session: CodevalancheReadAloudSession): boolean {
  if (dictationCaptures.size > 0 || dictations.size > 0 || (holder !== null && !voiceModeCanReadAloud?.())) return false
  stopCodevalancheReadAloud()
  readAloud = session
  return true
}

export function releaseCodevalancheReadAloud(session: CodevalancheReadAloudSession): void {
  if (readAloud === session) readAloud = null
}

export function stopCodevalancheReadAloud(): void {
  readAloud?.stop()
}

export function readCodevalancheReadAloudPlayback(): CodevalancheReadAloudSession | null {
  return readAloud?.isPlaying() ? readAloud : null
}

/** Takes voice mode for `who`. False when another composer in this window already has it. */
export function claimCodevalancheVoiceMode(who: object, canReadAloud?: () => boolean): boolean {
  if (holder !== null && holder !== who) return false
  voiceModeCanReadAloud = canReadAloud ?? null
  if (holder !== who) {
    holder = who
    stopCodevalancheReadAloud()
    emit()
  }
  return true
}

/** Gives voice mode back. Safe to call when `who` never had it. */
export function releaseCodevalancheVoiceMode(who: object): void {
  if (holder !== who) return
  holder = null
  voiceModeCanReadAloud = null
  emit()
}

export function isCodevalancheVoiceModeHeldElsewhere(who: object): boolean {
  return holder !== null && holder !== who
}

/** True while another composer in this window runs voice mode. */
export function useCodevalancheVoiceModeHeldElsewhere(who: object): boolean {
  return useSyncExternalStore(subscribe, () => isCodevalancheVoiceModeHeldElsewhere(who), () => false)
}

const dictations = new Set<object>()

/** A composer's dictation started or stopped recording. Returns the undo, for an effect's cleanup. */
export function noteCodevalancheDictationRecording(who: object, recording: boolean): () => void {
  const had = dictations.has(who)
  if (recording) {
    dictations.add(who)
    stopCodevalancheReadAloud()
  } else dictations.delete(who)
  if (had !== recording) emit()
  return () => { if (dictations.delete(who)) emit() }
}

export function isCodevalancheDictationRecording(): boolean {
  return dictationCaptures.size > 0 || dictations.size > 0
}

/** True while any composer in this window records a dictation. */
export function useCodevalancheDictationRecording(): boolean {
  return useSyncExternalStore(subscribe, isCodevalancheDictationRecording, () => false)
}

/** The least of a DOM node this module reads; a test hands in plain objects. */
export type CodevalancheVoiceModeComposerNode = {
  contains(other: unknown): boolean
  compareDocumentPosition(other: unknown): number
}

export type CodevalancheVoiceModeComposer = {
  /** A node inside the composer's form, or null while it is not on screen. */
  readonly node: () => (CodevalancheVoiceModeComposerNode & { closest?(selector: string): unknown }) | null
}

const composers = new Set<CodevalancheVoiceModeComposer>()

/** A composer that can run voice mode came on screen. Returns the undo. */
export function registerCodevalancheVoiceModeComposer(composer: CodevalancheVoiceModeComposer): () => void {
  composers.add(composer)
  return () => { composers.delete(composer) }
}

/** DOCUMENT_POSITION_FOLLOWING, spelled out so this module needs no DOM globals. */
const FOLLOWING = 4

/**
 * Which composer a start means: the one whose form holds the focus, otherwise
 * the first in document order. Pure, over the forms handed in.
 */
export function pickCodevalancheVoiceModeShortcutTarget<T>(
  candidates: readonly { readonly composer: T; readonly form: CodevalancheVoiceModeComposerNode }[],
  activeElement: unknown,
): T | null {
  if (candidates.length === 0) return null
  const focused = activeElement ? candidates.find(candidate => candidate.form.contains(activeElement)) : undefined
  if (focused) return focused.composer
  let first = candidates[0]!
  for (const candidate of candidates.slice(1)) {
    if ((candidate.form.compareDocumentPosition(first.form) & FOLLOWING) !== 0) first = candidate
  }
  return first.composer
}

/** A composer the person can see: not in a hidden or inert part of the window (a narrow window's other tab, the conversation under a maximized pane). */
function isOnScreen(form: CodevalancheVoiceModeComposerNode): boolean {
  const element = form as CodevalancheVoiceModeComposerNode & {
    closest?(selector: string): unknown
    checkVisibility?(options?: { visibilityProperty?: boolean }): boolean
  }
  if (element.closest?.("[inert]")) return false
  return typeof element.checkVisibility === "function" ? element.checkVisibility({ visibilityProperty: true }) : true
}

/**
 * Whether the voice mode shortcut, pressed while no voice mode runs, is for
 * `composer`. One press starts one conversation, and one the person can see.
 */
export function isCodevalancheVoiceModeShortcutTarget(composer: CodevalancheVoiceModeComposer, activeElement: unknown): boolean {
  const candidates: { composer: CodevalancheVoiceModeComposer; form: CodevalancheVoiceModeComposerNode }[] = []
  for (const candidate of composers) {
    const node = candidate.node()
    if (!node) continue
    const form = (node.closest?.("form") as CodevalancheVoiceModeComposerNode | null | undefined) ?? node
    candidates.push({ composer: candidate, form })
  }
  // A composer that never registered (a test mounting the component alone) answers for itself.
  if (!composers.has(composer) || candidates.length === 0) return true
  const visible = candidates.filter(candidate => isOnScreen(candidate.form))
  return pickCodevalancheVoiceModeShortcutTarget(visible.length > 0 ? visible : candidates, activeElement) === composer
}
