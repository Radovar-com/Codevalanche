// Only the Studio's own file players. Never touch calls, microphone tracks,
// other windows, the reply itself, or the operating system's mixer.
const selector = "audio[data-cv-voice-media],video[data-cv-voice-media]"
type Level = { volume: number; gain: number; last: number; frame: number | null }
const levels = new WeakMap<HTMLMediaElement, Level>()

export function readMediaVolume(media: HTMLMediaElement) {
  const level = levels.get(media)
  return level && level.last === media.volume ? level.volume : media.volume
}

export function setMediaVolume(media: HTMLMediaElement, value: number) {
  const level = levels.get(media)
  if (level) level.volume = value
  media.volume = value * (level?.gain ?? 1)
  if (level) level.last = media.volume
}

function fade(view: Window, media: HTMLMediaElement, target: number, duration: number) {
  const level = levels.get(media) ?? { volume: media.volume, gain: 1, last: media.volume, frame: null }
  if (level.frame !== null) view.cancelAnimationFrame(level.frame)
  if (media.volume !== level.last) {
    // A native media control or another application feature took over.
    levels.delete(media)
    return
  }
  levels.set(media, level)
  const start = view.performance.now(), initial = level.gain
  function update(now: number) {
    level.frame = null
    if (level.last !== media.volume) { levels.delete(media); return }
    const t = Math.min(1, Math.max(0, (now - start) / duration))
    level.gain = t === 1 ? target : initial + (target - initial) * t * t * (3 - 2 * t)
    media.volume = level.volume * level.gain
    level.last = media.volume
    if (t < 1) level.frame = view.requestAnimationFrame(update)
    else if (target === 1) levels.delete(media)
  }
  level.frame = view.requestAnimationFrame(update)
}

/** The voice session owns the reduction. Gaps between sentences never pump the music. */
export function focusVoiceMedia(doc: Document) {
  const view = doc.defaultView
  if (!view?.requestAnimationFrame) return () => {}
  const playing = new Set<HTMLMediaElement>()
  function duck(media: HTMLMediaElement) {
    if (media.paused || playing.has(media)) return
    playing.add(media)
    fade(view!, media, 0.3, 180)
  }
  function onPlay(event: Event) {
    const target = event.target as HTMLMediaElement | null
    if (target?.matches?.(selector)) duck(target)
  }
  doc.querySelectorAll<HTMLMediaElement>(selector).forEach(duck)
  doc.addEventListener("play", onPlay, true)
  return () => {
    doc.removeEventListener("play", onPlay, true)
    for (const media of playing) if (levels.has(media)) fade(view, media, 1, 720)
    playing.clear()
  }
}
