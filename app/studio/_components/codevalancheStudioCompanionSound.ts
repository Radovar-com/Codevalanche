"use client"

/**
 * Codevalanche Companion — the chirp, synthesized.
 *
 * NO BINARY ASSETS. The pet's one sound is two short oscillator notes built at
 * play time with the Web Audio API. That is not a purity exercise: an audio file
 * would have to be packed, resolved from a standalone server root, and shipped
 * in the installer, and every one of those is a way for a decoration to become a
 * 404 in a packaged build.
 *
 * SILENT UNLESS ASKED. This function is only reachable when the user has turned
 * sounds ON in Settings > Companion, which is off by default. It also refuses to
 * run when the audio context cannot be created or is suspended by autoplay
 * policy — a click on the pet is a user gesture, so that normally resolves, and
 * when it does not the pet is simply quiet.
 */

let context: AudioContext | null = null

function resolveContext(): AudioContext | null {
  if (typeof window === "undefined") return null
  const Ctor =
    window.AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) return null
  try {
    if (!context) context = new Ctor()
    return context
  } catch {
    return null
  }
}

/** Two eighth notes, a fifth apart, at a volume that cannot startle anybody. */
export function playCodevalancheCompanionChirp(): void {
  const audio = resolveContext()
  if (!audio) return
  try {
    if (audio.state === "suspended") void audio.resume()
    const start = audio.currentTime
    for (const [index, frequency] of [660, 990].entries()) {
      const oscillator = audio.createOscillator()
      const gain = audio.createGain()
      oscillator.type = "square"
      oscillator.frequency.value = frequency
      // A square wave at full gain is a buzzer. 0.04 is a chirp.
      gain.gain.setValueAtTime(0.0001, start + index * 0.08)
      gain.gain.exponentialRampToValueAtTime(0.04, start + index * 0.08 + 0.01)
      gain.gain.exponentialRampToValueAtTime(0.0001, start + index * 0.08 + 0.07)
      oscillator.connect(gain)
      gain.connect(audio.destination)
      oscillator.start(start + index * 0.08)
      oscillator.stop(start + index * 0.08 + 0.08)
    }
  } catch {
    // A decoration never fails loudly.
  }
}
