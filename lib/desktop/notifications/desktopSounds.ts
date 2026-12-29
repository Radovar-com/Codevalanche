import type { DesktopHostArgs } from "../../generated/contracts/desktop-host/index.ts"
import type { CodevalancheNotificationEvent } from "../codevalancheDesktopNotifications.ts"
import type { CodevalancheNotificationSettings } from "../settings/index.ts"
import { readCodevalancheWebStorageItem, writeCodevalancheWebStorageItem } from "../../ui/codevalancheRenamedWebStorage.ts"
import { notificationSessionScope } from "./notificationStateRead.ts"

type DesktopSound = "finished" | "decision" | "blocked" | "mission" | "launch"
type SoundTarget = Pick<DesktopHostArgs<"notifications_publish">["request"], "workspaceId" | "conversationId">
type SoundNotice = SoundTarget & {
  event: CodevalancheNotificationEvent
  eventId: string
  providerTaskId: string
  soundRunId?: string
  missionResult?: boolean
  soundStillRelevant?: () => boolean
}
type SoundCandidate = SoundNotice & { sound: Exclude<DesktopSound, "launch">; scope: string; at: number }
const priority = { finished: 1, mission: 2, decision: 3, blocked: 4 }
const switches = { finished: "soundFinished", mission: "soundMission", decision: "soundDecision", blocked: "soundBlocked" } as const
const receiptKey = "codevalanche.sound.receipts.v1"
const pending = new Map<string, SoundCandidate>()
let timer: ReturnType<typeof setTimeout> | undefined
let current: HTMLAudioElement | undefined
let visible: SoundTarget | null = null
let focusMode = false
let epoch = 0
let activeRecorders = 0
const voiceLock = "codevalanche.sounds.voice"

/** Absent in an old engine: the lock and the page's own voice state still silence this window. */
function openVoiceChannel() {
  return typeof BroadcastChannel === "undefined" ? undefined : new BroadcastChannel(voiceLock)
}

/** A short opaque receipt: no project name, conversation text or id is ever stored. */
async function opaqueId(parts: readonly (string | null)[]) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(parts))))
  return Array.from(hash.slice(0, 16), byte => byte.toString(16).padStart(2, "0")).join("")
}

/** What this module stored under `key`, or null when it is missing or not JSON. */
function stored(key: string): unknown {
  const raw = readCodevalancheWebStorageItem(() => localStorage, key)
  if (!raw) return null
  try { return JSON.parse(raw) } catch { return null }
}

const store = (key: string, value: unknown) => writeCodevalancheWebStorageItem(() => localStorage, key, JSON.stringify(value))
const strings = (value: unknown, limit: number) =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").slice(0, limit) : []

function voiceBusy() {
  return activeRecorders > 0 || !!document.querySelector('.cv-voice-live, [data-voice-phase="recording"], .cv-voice-glow:not([data-mood="off"])')
}

/** A sound is optional: a refusal leaves only a line in the console. */
// eslint-disable-next-line no-console -- the raw cause stays in the log; the page goes on without it
export const soundSkipped = (reason: unknown) => { console.debug("Notification sound skipped", reason) }

export function reserveVoiceChannel() {
  activeRecorders++
  silenceDesktopSounds()
  let release!: () => void
  const done = new Promise<void>(resolve => { release = resolve })
  if (navigator.locks) void navigator.locks.request(voiceLock, { mode: "shared" }, () => done).catch(soundSkipped)
  const channel = openVoiceChannel()
  channel?.postMessage("stop")
  channel?.close()
  let reserved = true
  return () => {
    if (!reserved) return
    reserved = false
    activeRecorders--
    release()
  }
}

export function silenceDesktopSounds() {
  epoch++
  current?.pause()
  current = undefined
  pending.clear()
  clearTimeout(timer)
  timer = undefined
}

export function previewDesktopSound(sound: DesktopSound, volume = 60) {
  current?.pause()
  if (volume <= 0 || voiceBusy()) return
  const clip = new Audio("/sounds/" + sound + ".mp3")
  current = clip
  clip.volume = Math.min(1, volume / 100)
  // A missing device or an audio policy arrives here as a refusal and must never break work.
  void clip.play().catch(soundSkipped)
}

async function settings() {
  const { settingsClient } = await import("../settings/index.ts")
  const result = await settingsClient.fetchCodevalancheDesktopSettings(fetch, { attempts: 1, deadlineMs: 1800 })
  const prefs = result.settings.notifications
  return result.ok && prefs?.enabled && prefs.sound && prefs.soundVolume !== 0 ? prefs : null
}

function allowed(item: SoundCandidate, prefs: CodevalancheNotificationSettings) {
  const frequency = item.sound === "blocked" ? prefs.failures : item.sound === "decision" ? prefs.approvalRequests : prefs.agentFinished
  if (!prefs[switches[item.sound]] || frequency === "never" || focusMode || voiceBusy()) return false
  if (document.hasFocus() && (frequency === "unfocused" ||
    (visible?.workspaceId === item.workspaceId && visible.conversationId === item.conversationId))) return false
  return Date.now() - item.at < 6500 && notificationSessionScope() === item.scope && (item.soundStillRelevant?.() ?? true)
}

const watchKey = "codevalanche.sound.watches.v1"

async function watchId(target: SoundTarget, runId: string) {
  return opaqueId([notificationSessionScope(), target.workspaceId, target.conversationId, runId])
}

export function watches(): string[] {
  return strings(stored(watchKey), 256)
}

export function setWatch(id: string, value: boolean) {
  const ids = watches().filter(key => key !== id)
  if (value) ids.unshift(id)
  store(watchKey, ids.slice(0, 256))
}

export async function watchableRun(target: SoundTarget, runId: string) {
  const prefs = await settings()
  if (!prefs?.soundFinished || !prefs.soundWatchedOnly || prefs.agentFinished === "never") return null
  return watchId(target, runId)
}

async function flush() {
  timer = undefined
  const generation = epoch
  const batch = [...pending.values()].sort((a,b) => priority[b.sound] - priority[a.sound])
  pending.clear()
  if (!batch.length || !navigator.locks || !crypto.subtle) return
  const prefs = await settings()
  if (!prefs || generation !== epoch) return
  const targets = await Promise.all(batch.map(item => item.sound === "finished" || item.sound === "blocked"
    ? watchId(item, item.soundRunId ?? item.providerTaskId) : null))
  const ids = await Promise.all(batch.map(item => opaqueId([item.workspaceId, item.conversationId, item.eventId])))
  await navigator.locks.request(receiptKey, async () => {
    const locks = await navigator.locks.query()
    if (generation !== epoch || locks.held?.some(lock => lock.name === voiceLock)) return
    const previous = stored(receiptKey) as { last?: unknown; seen?: unknown } | null
    const last = typeof previous?.last === "number" ? previous.last : 0
    const seen = new Set(strings(previous?.seen, 1024))
    const now = Date.now()
    const selected = new Set(watches())
    const choice = batch.find((item, i) => !seen.has(ids[i]!) &&
      (item.sound !== "finished" || !prefs.soundWatchedOnly || selected.has(targets[i] ?? "")) && allowed(item, prefs))
    for (const id of targets) if (id && selected.has(id)) setWatch(id, false)
    const play = choice && now - last >= 60000 && (!current || current.paused || current.ended)
    // Without a stored receipt another window could repeat the sound, so a refused write stays quiet.
    const kept = store(receiptKey, { last: play ? now : last, seen: [...new Set([...ids, ...seen])].slice(0, 1024) })
    if (kept && play && choice) previewDesktopSound(choice.sound, prefs.soundVolume)
  })
}

export function queueDesktopSound(input: SoundNotice) {
  const scope = notificationSessionScope()
  if (!scope || typeof document === "undefined" || focusMode || voiceBusy()) return
  const sound = input.event === "failure" ? "blocked" : input.event === "finished"
    ? (input.missionResult ? "mission" : "finished") : "decision"
  const key = JSON.stringify([input.workspaceId, input.conversationId, input.eventId])
  if (pending.has(key)) return
  const item: SoundCandidate = { ...input, scope, at: Date.now(), sound }
  if (pending.size >= 1024) {
    const lower = [...pending].find(([,candidate]) => priority[candidate.sound] < priority[sound])
    if (!lower) return
    pending.delete(lower[0])
  }
  pending.set(key, item)
  timer ??= setTimeout(() => { void flush().catch(soundSkipped) }, 3000)
}

export function setVisibleSoundTarget(target: SoundTarget | null) {
  visible = target
}

const launchKey = "codevalanche.sound.launch.v1"
export function consumeFirstEntry(withSound: boolean) {
  writeCodevalancheWebStorageItem(() => sessionStorage, launchKey, "1")
  if (withSound) previewDesktopSound("launch")
}

export async function playLaunchOnce() {
  // The desktop window sets this for the main Studio opened without arguments: no command-line open, deep link or recovery.
  if (!(window as Window & { __cvPlainLaunch?: boolean }).__cvPlainLaunch) return
  if (readCodevalancheWebStorageItem(() => sessionStorage, launchKey)) return
  if (!writeCodevalancheWebStorageItem(() => sessionStorage, launchKey, "1")) return
  if (location.search || location.hash || !document.hasFocus() || performance.now() > 15000) return
  const generation = epoch
  const prefs = await settings()
  if (navigator.locks && (await navigator.locks.query()).held?.some(lock => lock.name === voiceLock)) return
  if (generation === epoch && prefs?.soundLaunch && !focusMode && document.hasFocus() && !voiceBusy() && !current) {
    previewDesktopSound("launch", prefs.soundVolume)
  }
}

export function watchDesktopSoundPolicy() {
  const changed = () => { silenceDesktopSounds() }
  const channel = openVoiceChannel()
  if (channel) channel.onmessage = changed
  const settingsChanged = () => { changed(); channel?.postMessage("stop") }
  const focus = () => { focusMode = !!document.fullscreenElement; if (focusMode) changed() }
  focus()
  document.addEventListener("fullscreenchange", focus)
  window.addEventListener("codevalanche-desktop-settings-changed", settingsChanged)
  return () => {
    channel?.close()
    document.removeEventListener("fullscreenchange", focus)
    window.removeEventListener("codevalanche-desktop-settings-changed", settingsChanged)
  }
}
