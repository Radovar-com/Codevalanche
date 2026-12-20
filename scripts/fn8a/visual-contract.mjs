import { PNG } from 'pngjs'

/** Compare every channel of every pixel. No tolerance, crop, mask, or AA filter. */
export function comparePngs(referenceBytes, staticBytes) {
  const reference = PNG.sync.read(referenceBytes)
  const candidate = PNG.sync.read(staticBytes)
  if (reference.width !== candidate.width || reference.height !== candidate.height) {
    return { equal: false, dimensionsEqual: false, referenceSize: [reference.width, reference.height], staticSize: [candidate.width, candidate.height] }
  }
  const diff = new PNG({ width: reference.width, height: reference.height })
  let differentPixels = 0
  let maxChannelDelta = 0
  let minX = reference.width; let minY = reference.height; let maxX = -1; let maxY = -1
  for (let offset = 0; offset < reference.data.length; offset += 4) {
    let changed = false
    for (let channel = 0; channel < 4; channel++) {
      const delta = Math.abs(reference.data[offset + channel] - candidate.data[offset + channel])
      if (delta) changed = true
      maxChannelDelta = Math.max(maxChannelDelta, delta)
    }
    if (changed) {
      differentPixels++
      const pixel = offset / 4; const x = pixel % reference.width; const y = Math.floor(pixel / reference.width)
      minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y)
    }
    diff.data[offset] = changed ? 255 : 0
    diff.data[offset + 1] = 0
    diff.data[offset + 2] = changed ? 255 : 0
    diff.data[offset + 3] = 255
  }
  return { equal: differentPixels === 0, dimensionsEqual: true, width: reference.width, height: reference.height,
    differentPixels, totalPixels: reference.width * reference.height, maxChannelDelta,
    bounds: differentPixels ? { minX, minY, maxX, maxY } : null, diffBytes: PNG.sync.write(diff) }
}

export function uniformPng(bytes) {
  const png = PNG.sync.read(bytes)
  const first = png.data.subarray(0, 4)
  for (let offset = 4; offset < png.data.length; offset += 4) {
    if (!first.equals(png.data.subarray(offset, offset + 4))) return false
  }
  return true
}
