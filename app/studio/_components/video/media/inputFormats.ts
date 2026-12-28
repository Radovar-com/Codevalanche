// Picker hints are capabilities, never approval of any individual input.
type InputFormats = { mov: boolean, webm: boolean, hevc: boolean }
export const mp4Only: InputFormats = { mov: false, webm: false, hevc: false }
export const browserExportOnly = new WeakSet<File>()

export async function supportedInputs(): Promise<InputFormats> {
  if (typeof VideoEncoder === "undefined" || typeof VideoDecoder === "undefined" ||
    typeof VideoFrame === "undefined" || typeof document === "undefined") return mp4Only
  const video = document.createElement("video")
  const supports = async (container: string, codec: string) => {
    try {
      return !!video.canPlayType(`video/${container}; codecs="${codec}"`) &&
        !!(await VideoDecoder.isConfigSupported({ codec, codedWidth: 320, codedHeight: 180 })).supported
    } catch { return false }
  }
  try {
    const output = await VideoEncoder.isConfigSupported({ codec:"avc1.42E028", width:1920, height:1080,
      framerate:30, bitrate:8000000, latencyMode:"realtime", avc:{format:"avc"} })
    if (!output.supported) return mp4Only
    // Chromium demuxes ISO-derived QuickTime through its MP4 path. The file
    // still has to pass actual playback, audio and round-trip tests at open.
    const [mov, vp8, vp9, hevc] = await Promise.all([
      supports("mp4", "avc1.42E028"), supports("webm", "vp8"),
      supports("webm", "vp09.00.10.08"), supports("mp4", "hvc1.1.6.L93.B0"),
    ])
    return { mov, webm: vp8 || vp9, hevc }
  } catch { return mp4Only }
}

export function acceptsQuickTime(header: Uint8Array) {
  if (header.length < 16) return false
  const n = new DataView(header.buffer, header.byteOffset, header.byteLength).getUint32(0)
  return n >= 16 && n <= 4096 && n % 4 === 0 && String.fromCharCode(...header.subarray(4, 12)) === "ftypqt  "
}
