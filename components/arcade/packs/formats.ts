const MiB = 1024 * 1024
export const formats = {
  mp3: { mime: "audio/mpeg", limit: 32 * MiB },
  png: { mime: "image/png", limit: 16 * MiB },
  grid: { mime: "application/json", limit: MiB },
} as const

export type Format = keyof typeof formats

// Supported audio profile: optional bounded ID3v2, then complete MPEG-1 Layer III
// frames at one sample rate, VBR allowed. No trailing tags or other payload.
function isMp3(data: Uint8Array): boolean {
  const kbps = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
  const rates = [44100, 48000, 32000, 0]
  let offset = 0
  if (data[0] === 73 && data[1] === 68 && data[2] === 51) {
    if (data.length < 10 || ![3, 4].includes(data[3]) || data[5] !== 0) return false
    for (const byte of data.subarray(6, 10)) {
      if (byte > 127) return false
      offset = offset * 128 + byte
    }
    if (offset > 64 * 1024) return false
    offset += 10
  }
  let frames = 0
  let rate = 0
  while (offset + 4 <= data.length) {
    if (data[offset] !== 255 || (data[offset + 1] & 254) !== 250) return false
    const header = data[offset + 2]
    const bitrate = kbps[header >>> 4]
    const hz = rates[(header >>> 2) & 3]
    if (!bitrate || !hz || (rate && hz !== rate)) return false
    rate = hz
    offset += Math.floor(144000 * bitrate / rate) + ((header >>> 1) & 1)
    frames++
  }
  return offset === data.length && frames >= 2 && frames * 1152 <= rate * 600
}

// A single, non-interlaced RGB/RGBA image. Check the dimensions before decode.
// Exclude animations, metadata and embedded profiles by allowing only three chunk types.
async function isPng(buffer: ArrayBuffer): Promise<boolean> {
  const view = new DataView(buffer)
  if (buffer.byteLength < 57 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a
    || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return false
  const width = view.getUint32(16)
  const height = view.getUint32(20)
  if (!width || !height || width > 4096 || height > 4096 || width * height > 8 * 1024 * 1024
    || view.getUint8(24) !== 8 || ![2, 6].includes(view.getUint8(25))
    || view.getUint8(26) || view.getUint8(27) || view.getUint8(28)) return false
  let offset = 33
  while (offset + 12 < buffer.byteLength) {
    if (view.getUint32(offset + 4) !== 0x49444154) return false // IDAT
    offset += view.getUint32(offset) + 12
  }
  if (offset + 12 !== buffer.byteLength || view.getUint32(offset) !== 0
    || view.getUint32(offset + 4) !== 0x49454e44) return false // IEND
  try {
    const bitmap = await createImageBitmap(new Blob([buffer], { type: formats.png.mime }))
    const matches = bitmap.width === width && bitmap.height === height
    bitmap.close()
    return matches
  } catch {
    return false
  }
}

// Grid v1 contains only rectangular tile maps. The local game owns all behavior.
function isGrid(buffer: ArrayBuffer): boolean {
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer))
    return value?.version === 1 && Object.keys(value).length === 2
      && Array.isArray(value.levels) && value.levels.length > 0 && value.levels.length <= 256
      && value.levels.every((level: unknown) =>
        Array.isArray(level) && level.length > 0 && level.length <= 128
        && level.every(row => Array.isArray(row) && row.length > 0 && row.length <= 128
          && row.length === level[0].length
          && row.every(tile => Number.isInteger(tile) && tile >= 0 && tile <= 255)))
  } catch {
    return false
  }
}

export async function validContent(format: Format, buffer: ArrayBuffer): Promise<boolean> {
  if (buffer.byteLength > formats[format].limit) return false
  switch (format) {
    case "mp3": return isMp3(new Uint8Array(buffer))
    case "png": return isPng(buffer)
    case "grid": return isGrid(buffer)
  }
}
