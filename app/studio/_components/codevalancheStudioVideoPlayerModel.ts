/**
 * The arithmetic of the Studio's own video player (owner, 14 Oct 2026), kept
 * apart from the component so that it is decided, and tested, without a
 * browser: how a time is written, where a key or a pointer sends the playhead,
 * and what shape the picture's box takes.
 */

/** The speeds the settings menu offers. */
export const CODEVALANCHE_STUDIO_VIDEO_PLAYBACK_SPEEDS: readonly number[] = Object.freeze([0.5, 1, 1.25, 1.5, 2])

/** One press of an arrow key on the progress bar moves the playhead this far. */
export const CODEVALANCHE_STUDIO_VIDEO_SEEK_STEP_SECONDS = 5

/** The controls leave the picture this long after the pointer last moved, while it plays. */
export const CODEVALANCHE_STUDIO_VIDEO_CONTROLS_HIDE_MS = 2500

/** A picture is never boxed narrower than 1:2 or wider than 5:2: past that it is letterboxed. */
const MIN_ASPECT = 0.5
const MAX_ASPECT = 2.5
const DEFAULT_ASPECT = 16 / 9

function isKnownDuration(duration: number): boolean {
  return Number.isFinite(duration) && duration > 0
}

/** `0:06`, `12:34`, `1:02:03`: what the player shows for a position or a length. */
export function formatCodevalancheStudioVideoTime(seconds: number): string {
  const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const rest = String(total % 60).padStart(2, "0")
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`
}

/** `1×`, `0.5×`, `1.25×`. */
export function formatCodevalancheStudioPlaybackSpeed(speed: number): string {
  return `${speed}×`
}

/** A position held inside the video. An unknown length has no end to hold it against. */
export function clampCodevalancheStudioVideoTime(time: number, duration: number): number {
  if (!Number.isFinite(time) || time < 0) return 0
  return isKnownDuration(duration) ? Math.min(time, duration) : time
}

/**
 * Where a key on the progress bar sends the playhead, or null when the key
 * means nothing there: arrows move it by five seconds, Home and End go to the
 * ends. Without a known length there is nowhere to seek and no key does.
 */
export function resolveCodevalancheStudioVideoSeekKey(key: string, current: number, duration: number): number | null {
  if (!isKnownDuration(duration)) return null
  const step = CODEVALANCHE_STUDIO_VIDEO_SEEK_STEP_SECONDS
  switch (key) {
    case "ArrowLeft":
    case "ArrowDown":
      return clampCodevalancheStudioVideoTime(current - step, duration)
    case "ArrowRight":
    case "ArrowUp":
      return clampCodevalancheStudioVideoTime(current + step, duration)
    case "Home":
      return 0
    case "End":
      return duration
    default:
      return null
  }
}

/** The time under a pointer on the progress bar (`left`/`width` are the bar's box). */
export function resolveCodevalancheStudioVideoScrubTime(clientX: number, left: number, width: number, duration: number): number {
  if (!isKnownDuration(duration) || !(width > 0)) return 0
  const fraction = Math.min(1, Math.max(0, (clientX - left) / width))
  return fraction * duration
}

/** The box ratio for a picture of this size; 16:9 until the size is known. */
export function resolveCodevalancheStudioVideoAspect(width: number, height: number): number {
  if (!(width > 0) || !(height > 0)) return DEFAULT_ASPECT
  return Math.min(MAX_ASPECT, Math.max(MIN_ASPECT, width / height))
}
