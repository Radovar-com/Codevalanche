"use client"

/**
 * Voice mode in the composer's SEND SLOT (owner-approved redesign, 9 Nov 2026,
 * mockup https://claude.ai/artifact/UVJW7Cp9JxcZpLutDcKPMn).
 *
 * Voice mode itself still lives with the microphone in the run bar under the
 * composer (`CodevalancheComposerVoiceMode`), but what the person SEES of it is
 * in the editor row: the round start button when the composer is empty, the
 * "Stop" pill while it runs, the capsule while they type, the placeholder
 * words and the light behind the box. The two subtrees meet in this small
 * per-window store, like the live chat bubbles (`codevalancheVoiceModeLive.ts`).
 *
 * The functions published here are stable wrappers (the publisher keeps them
 * in refs), so a snapshot changes only when something drawn changes.
 */

import { useSyncExternalStore } from "react"

import type { VoiceLiveMood } from "@/components/ui/voice-live"

export type CodevalancheVoiceModeSlotSnapshot = {
  /** Voice mode is running (or opening the microphone). */
  readonly running: boolean
  /** What the light, the bars and the placeholder say. "off" while idle. */
  readonly mood: VoiceLiveMood
  /** Listening is paused (the person turned the microphone off, or is typing). */
  readonly paused: boolean
  /** The speech engine is still loading. */
  readonly preparing?: boolean
  /** Starts voice mode; null when the selected model cannot hold a hands-free turn. */
  readonly start: (() => void) | null
  readonly startHeld?: boolean
  readonly prepare?: () => () => void
  readonly stop: () => void
  /** The live level for the light and the bars. */
  readonly readLevel: () => number | null
  readonly shortcutLabel: string | null
  /** The Stop control's full name: "Stop voice mode · <where the voice goes> · <shortcut>". */
  readonly stopTitle: string
  /** Id of the notice explaining why voice mode cannot start, while one is shown. */
  readonly noticeId: string | null
  /**
   * The person has (true) or no longer has (false) something in the composer
   * while voice mode runs: the microphone pauses so it does not hear the keys,
   * and listens again after the message is sent or cleared.
   */
  readonly setTyping: (typing: boolean) => void
  /**
   * Whether `text` is what voice mode itself put in the composer: the person's
   * spoken words on their way out, or put back by a run that failed. They are
   * not typing: the microphone keeps listening and the slot keeps "Stop".
   */
  readonly isSpoken: (text: string) => boolean
}

const listeners = new Set<() => void>()
const slots = new Map<string, CodevalancheVoiceModeSlotSnapshot>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function same(a: CodevalancheVoiceModeSlotSnapshot | undefined, b: CodevalancheVoiceModeSlotSnapshot | null): boolean {
  if (!a || !b) return !a && !b
  return a.running === b.running && a.mood === b.mood && a.paused === b.paused && a.preparing === b.preparing
    && a.startHeld === b.startHeld && a.start === b.start && a.prepare === b.prepare && a.stop === b.stop
    && a.readLevel === b.readLevel && a.shortcutLabel === b.shortcutLabel && a.stopTitle === b.stopTitle && a.noticeId === b.noticeId
    && a.setTyping === b.setTyping && a.isSpoken === b.isSpoken
}

export function publishCodevalancheVoiceModeSlot(ownerId: string, snapshot: CodevalancheVoiceModeSlotSnapshot | null) {
  if (same(slots.get(ownerId), snapshot)) return
  if (snapshot) slots.set(ownerId, snapshot)
  else slots.delete(ownerId)
  for (const listener of [...listeners]) listener()
}

export function readCodevalancheVoiceModeSlot(ownerId: string | null | undefined): CodevalancheVoiceModeSlotSnapshot | null {
  return ownerId ? slots.get(ownerId) ?? null : null
}

export function useCodevalancheVoiceModeSlot(ownerId: string | null | undefined): CodevalancheVoiceModeSlotSnapshot | null {
  return useSyncExternalStore(subscribe, () => readCodevalancheVoiceModeSlot(ownerId), () => null)
}

/** The surface's phase, as the light and the placeholder name it. */
export function resolveCodevalancheVoiceModeMood(voice: {
  readonly active: boolean
  readonly starting?: boolean
  readonly phase: string
  readonly playbackStarted?: boolean
  readonly hearing?: boolean
  readonly paused?: boolean
}, typing: boolean): VoiceLiveMood {
  if (!voice.active && !voice.starting) return "off"
  if (voice.starting) return "starting"
  if (voice.phase === "speaking") return voice.playbackStarted === false ? "thinking" : "speaking"
  if (typing) return "typing"
  // Words still being transcribed, or a person talking over the agent's work,
  // are still the person's turn (kept from the dock, 23 Oct 2026).
  if (voice.phase === "thinking" && !voice.hearing) return "thinking"
  return "listening"
}

/** The composer's placeholder while voice mode runs (null: the normal one). */
export const CODEVALANCHE_VOICE_MODE_PLACEHOLDER_KEYS = {
  starting: "studio.remaining.voiceMode.ui.placeholderStarting",
  preparing: "studio.remaining.voiceMode.ui.placeholderPreparing",
  listening: "studio.remaining.voiceMode.ui.placeholderListening",
  thinking: "studio.remaining.voiceMode.ui.placeholderThinking",
  speaking: "studio.remaining.voiceMode.ui.placeholderSpeaking",
  paused: "studio.remaining.voiceMode.ui.paused",
} as const

export function resolveCodevalancheVoiceModePlaceholderKey(slot: Pick<CodevalancheVoiceModeSlotSnapshot, "running" | "mood" | "paused" | "preparing"> | null):
  (typeof CODEVALANCHE_VOICE_MODE_PLACEHOLDER_KEYS)[keyof typeof CODEVALANCHE_VOICE_MODE_PLACEHOLDER_KEYS] | null {
  if (!slot?.running) return null
  if (slot.mood === "starting") return CODEVALANCHE_VOICE_MODE_PLACEHOLDER_KEYS.starting
  if (slot.mood === "speaking") return CODEVALANCHE_VOICE_MODE_PLACEHOLDER_KEYS.speaking
  if (slot.paused && slot.mood !== "typing") return CODEVALANCHE_VOICE_MODE_PLACEHOLDER_KEYS.paused
  if (slot.mood === "thinking") return CODEVALANCHE_VOICE_MODE_PLACEHOLDER_KEYS.thinking
  if (slot.preparing) return CODEVALANCHE_VOICE_MODE_PLACEHOLDER_KEYS.preparing
  return CODEVALANCHE_VOICE_MODE_PLACEHOLDER_KEYS.listening
}

/**
 * What the send slot shows. `hasContent`: text, an attachment or pasted text
 * in the composer. Voice unavailable (`start` null, no slot): the plain Send.
 * While a run is going only the project Coordinator offers a new voice
 * conversation beside Stop. A voice mode already on keeps its pill.
 */
export type CodevalancheComposerSendSlotFace = "send" | "voice-start" | "voice-stop" | "voice-split"

export function resolveCodevalancheComposerSendSlotFace(slot: Pick<CodevalancheVoiceModeSlotSnapshot, "running" | "start"> | null, hasContent: boolean, agentRunning = false, projectCoordinator = false): CodevalancheComposerSendSlotFace {
  if (slot?.running) return hasContent ? "voice-split" : "voice-stop"
  if (!hasContent && slot?.start && (!agentRunning || projectCoordinator)) return "voice-start"
  return "send"
}

/** Stop's full name: what it stops, where the voice goes (audit V-2) and the live shortcut. */
export function formatCodevalancheVoiceModeStopTitle(stop: string, destination: string | null | undefined, shortcut: string | null | undefined): string {
  const where = typeof destination === "string" && destination.trim().length > 0 ? destination.trim() : null
  return [stop, where, shortcut].filter(Boolean).join(" · ")
}
