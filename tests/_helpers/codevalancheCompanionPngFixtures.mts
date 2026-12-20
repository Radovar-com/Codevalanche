import { deflateSync } from "node:zlib"

// Valid inert RGBA PNG sheets, generated entirely in memory. The decoder seam
// may be delayed without giving the Settings normalizer an impossible source.
function sheet(width: number, height: number) {
  function chunk(kind: string, data: Buffer) {
    const tag = Buffer.from(kind), length = Buffer.alloc(4), checksum = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    let crc = 0xffffffff
    for (const byte of Buffer.concat([tag, data])) {
      crc ^= byte
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (-(crc & 1) & 0xedb88320)
    }
    checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0)
    return Buffer.concat([length, tag, data, checksum])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6
  const bytes = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header), chunk("IDAT", deflateSync(Buffer.alloc(height * (width * 4 + 1)))), chunk("IEND", Buffer.alloc(0))])
  return { bytes, dataUrl: "data:image/png;base64," + bytes.toString("base64") }
}
export const A06_COMPANION_SHEET_A = sheet(128, 96)
export const A06_COMPANION_SHEET_B = sheet(32, 192)
