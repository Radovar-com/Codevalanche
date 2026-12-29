import { MixError } from "../../../../../lib/desktop/video/error.ts"
import { init } from "../../../../../lib/desktop/video/model.ts"
import { unity } from "../../../../../lib/desktop/video/renderPlan.ts"
import { planSound } from "../audio/engine.ts"
import { encodeMovie } from "../encode.ts"
import { seek } from "../player.ts"
import { decodeAudio } from "./decodeAudio.ts"
import { openSequence } from "./sequence.ts"

// Exercise this file's actual demuxer at three positions and the MP4 export
// codecs. The short probe stays private and never publishes an export event.
export async function verifyImport(video: HTMLVideoElement, audio: AudioBuffer | undefined, signal: AbortSignal) {
  const ms = Math.min(200, Math.floor(video.duration * 1000))
  if (ms < 100 || video.videoWidth > 4096 || video.videoHeight > 4096 ||
    video.videoWidth * video.videoHeight > 4096 * 2160) throw new MixError("input_size")
  if (audio && (!audio.length || audio.sampleRate !== 48000 || audio.numberOfChannels > 2 ||
    audio.duration > 300 || Math.abs(audio.duration - video.duration) > 0.1)) throw new MixError("input_audio")
  const mixed = audio ? planSound(Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i)),
    48000, init(ms, "youtube").present, unity) : undefined
  const blob = await encodeMovie({
    width: 1920, height: 1080, ms, signal, mixed, progress() {},
    async paint(canvas, time, active) {
      const t = time < ms / 3 ? 0 : time < 2 * ms / 3 ? video.duration / 2 : video.duration - 0.01
      await seek(video, t * 1000, active)
      active.throwIfAborted()
      if (video.readyState < 2 || Math.abs(video.currentTime - t) > 0.01) throw new MixError("input_seek")
      const frame = new VideoFrame(video)
      try {
        const ctx = canvas.getContext("2d", { alpha: false })
        if (!ctx || !("drawImage" in ctx) || !frame.displayWidth || !frame.displayHeight) throw new MixError("input_frame")
        ctx.drawImage(frame, 0, 0, canvas.width, canvas.height)
      } finally { frame.close() }
    },
  })
  const file = new File([blob], "probe.mp4", { type:"video/mp4" })
  const sequence = await openSequence(file, signal)
  try {
    for (const point of [0, ms - 1]) {
      const frame = await sequence.frameAt(point)
      if (frame.displayWidth !== 1920 || frame.displayHeight !== 1080 || Math.abs(frame.timestamp / 1000 - point) > 34)
        throw new MixError("output_frame")
    }
  } finally { sequence.close() }
  if (audio) {
    const decoded = await decodeAudio(file, signal, 48000, ms / 1000)
    if (!decoded.length || decoded.numberOfChannels !== audio.numberOfChannels ||
      Math.abs(decoded.duration - ms / 1000) > 0.05) throw new MixError("output_audio")
  }
  await seek(video, 0, signal)
}
