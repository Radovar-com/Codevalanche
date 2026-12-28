import { maxSteps, type MixHistory, type Montage } from "../../../../../lib/desktop/video/timeline.ts"
import { prepareVoiceStudio } from "../../../../../lib/desktop/video/voiceStudio.ts"
import { planSound } from "./engine.ts"
import type { MixSound } from "../../../../../lib/desktop/video/model.ts"

export const voiceLabel = "Voice Studio · −14 LUFS"

// Local to AudioDesk. Its snapshots use the same Undo/Redo stacks as cuts and fades.
// Never add an unsupported processing mode to a saved video project.
type AudioMontage = Montage & { voiceStudio?: true }
export function voiceEnabled(m: AudioMontage) {
  return m.voiceStudio === true
}

export function changeVoice(history: MixHistory, enabled: boolean, resetLabel?: string): MixHistory {
  const present: AudioMontage = { ...history.present }
  if (enabled === voiceEnabled(present) && !resetLabel) return history
  if (enabled) present.voiceStudio = true
  else delete present.voiceStudio
  if (resetLabel) delete present.sound
  return {
    ...history, present, revision: history.revision + 1,
    past: [...history.past, history.present].slice(-maxSteps),
    pastLabels: [...history.pastLabels, resetLabel ?? voiceLabel].slice(-maxSteps),
    future: [], futureLabels: [],
  }
}

export type VoiceMix = { buffer: AudioBuffer, lufs: number | null }

/** Render only the selected mix, directly into the one playback/WAV buffer. */
export async function voiceMix(input: AudioBuffer, m: Montage, sound: MixSound, signal: AbortSignal): Promise<VoiceMix> {
  signal.throwIfAborted()
  const data = Array.from({ length: input.numberOfChannels }, (_, ch) => input.getChannelData(ch))
  // Measure the mounted cuts and fades at unity. A later manual adjustment, including mute,
  // must not be cancelled by automatic loudness compensation.
  const source = planSound(data, input.sampleRate, m, { ...sound, gain: 1 })
  const plan = await prepareVoiceStudio(source, {}, signal)
  const gain = Math.min(sound.gain, plan.highest ? 10 ** (-1 / 20) / plan.highest : 1)
  const buffer = new AudioBuffer({ numberOfChannels: plan.numberOfChannels, sampleRate: plan.sampleRate, length: plan.length })
  const channels = Array.from({ length: plan.numberOfChannels }, (_, ch) => buffer.getChannelData(ch))
  let yieldAt = performance.now() + 12
  for (let start = 0; start < plan.length; start += 8192) {
    signal.throwIfAborted()
    const block = channels.map(channel => channel.subarray(start, start + 8192))
    plan.write(start, block)
    if (gain !== 1) {
      for (const channel of block) {
        for (let i = 0; i < channel.length; i++) channel[i] *= gain
      }
    }
    if (performance.now() >= yieldAt) {
      await new Promise<void>(resolve => setTimeout(resolve, 0))
      yieldAt = performance.now() + 12
    }
  }
  signal.throwIfAborted()
  const measured = plan.stats.outputLufs
  return { buffer, lufs: gain && measured !== null ? measured + 20 * Math.log10(gain) : null }
}
