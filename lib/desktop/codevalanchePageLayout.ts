/** The author and Studio share a 12-column CSS grid. Only coordinates, never running DOM, are editable. */
export type FrameBox = { x: number; y: number; w: number; h: number }
type Limits = { minW?: number; minH?: number }
export type BoardFrame = FrameBox & Limits & { selector: string; label: string }
export type Board = { selector: string; frames: BoardFrame[] }
export const dimensions = ["x","y","w","h"] as const
const overlaps = (a: FrameBox, b: FrameBox) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

export function validFrames(frames: BoardFrame[]) {
  return frames.length > 0 && frames.length <= 32 && frames.every((frame, i) =>
    dimensions.every(key => Number.isInteger(frame[key]) && frame[key] > 0) &&
    (frame.minW === undefined || (Number.isInteger(frame.minW) && frame.minW >= 1 && frame.w >= frame.minW)) &&
    (frame.minH === undefined || (Number.isInteger(frame.minH) && frame.minH >= 1 && frame.h >= frame.minH)) &&
    frame.x + frame.w <= 13 && frame.y + frame.h <= 161 && frame.h <= 40 &&
    !frames.slice(0, i).some(other => overlaps(frame, other)))
}

export function readFrameStyle(style: string): (FrameBox & Limits) | null {
  const box = {} as FrameBox & Limits
  for (const key of dimensions) {
    const matches = style.split(";").map(s => s.trim()).filter(s => s.startsWith("--cv-" + key + ":"))
    if (matches.length !== 1) return null
    const n = /^--cv-[xywh]:\s*([1-9]\d{0,2})(?:\s*!important)?$/u.exec(matches[0])
    if (!n) return null
    box[key] = Number(n[1])
  }
  for (const axis of ["w","h"] as const) {
    const declarations = style.split(";").map(s => s.trim()).filter(s => s.startsWith("--cv-min-" + axis + ":"))
    if (!declarations.length) continue
    const match = /^--cv-min-[wh]:\s*([1-9]\d?)(?:\s*!important)?$/u.exec(declarations[0])
    if (declarations.length !== 1 || !match || Number(match[1]) > box[axis]) return null
    box[axis === "w" ? "minW" : "minH"] = Number(match[1])
  }
  return box
}

export function frameCss(box: FrameBox) {
  return Object.fromEntries(dimensions.map(key => ["--cv-" + key, String(box[key])]))
}

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, Math.round(n)))
export const frameEdges = ["nw","n","ne","e","se","s","sw","w"] as const
export type FrameEdge = (typeof frameEdges)[number]

function resizeFrom(old: BoardFrame, dx: number, dy: number, edge: FrameEdge): BoardFrame {
  // Keep the opposite edge fixed, including for a legacy tile smaller than the default.
  const minW = old.minW ?? Math.min(3, old.w)
  const minH = old.minH ?? Math.min(3, old.h)
  const right = old.x + old.w, bottom = old.y + old.h
  const x = edge.includes("w") ? clamp(old.x + dx, 1, right - minW) : old.x
  const y = edge.includes("n") ? clamp(old.y + dy, Math.max(1, bottom - 40), bottom - minH) : old.y
  const w = edge.includes("e") ? clamp(old.w + dx, minW, 13 - x) : right - x
  const h = edge.includes("s") ? clamp(old.h + dy, minH, Math.min(40,161 - y)) : bottom - y
  return { ...old, x, y, w, h }
}

const byPosition = (a: FrameBox, b: FrameBox) => a.y - b.y || a.x - b.x

// Keep reading order within each column. A frame can rise only to the bottom
// of the highest obstruction in its own span. The edge being resized stays put.
function compact(frames: BoardFrame[], fixed: number) {
  const bottom = Array<number>(13).fill(1)
  const next = frames.slice()
  for (const tile of frames.slice().sort(byPosition)) {
    const index = frames.indexOf(tile)
    const y = index === fixed ? tile.y : Math.max(...bottom.slice(tile.x, tile.x + tile.w))
    if (y !== tile.y) next[index] = { ...tile, y }
    bottom.fill(y + tile.h, tile.x, tile.x + tile.w)
  }
  return next
}

export function arrangeFrames(initial: BoardFrame[], index: number, dx: number, dy: number, resize: boolean | FrameEdge, keyboard = false): BoardFrame[] {
  const old = initial[index]
  if (!old || !Number.isFinite(dx) || !Number.isFinite(dy)) return initial
  const next = resize
    ? resizeFrom(old, dx, dy, resize === true ? "se" : resize)
    : { ...old, x: clamp(old.x + dx, 1, 13 - old.w), y: clamp(old.y + dy, 1, 161 - old.h) }
  if (dimensions.every(k => next[k] === old[k])) return initial
  const frames = initial.slice()
  frames[index] = next
  const hits = initial.filter(frame => frame !== old && overlaps(frame, next))
  if (!resize && hits.length) {
    const other = hits[0]
    const equal = hits.length === 1 && old.w === other.w && old.h === other.h
    const inLine = other.x === old.x || other.y === old.y
    const centered = Math.abs(next.x - other.x) <= other.w / 2 && Math.abs(next.y - other.y) <= other.h / 2
    if (equal && (centered || (keyboard && inLine))) {
      frames[index] = { ...old, x: other.x, y: other.y }
      frames[initial.indexOf(other)] = { ...other, x: old.x, y: old.y }
      return compact(frames, -1)
    }
    // A one-cell nudge against an occupied slot is not a request to push a
    // whole column down. A drag over a neighbouring frame still swaps or inserts.
    if (Math.abs(next.x - old.x) + Math.abs(next.y - old.y) === 1) return initial
    if (hits.length === 1) {
      const swap = frames.slice()
      swap[initial.indexOf(other)] = { ...other, x: old.x, y: old.y }
      if (validFrames(swap)) return compact(swap, -1)
    }
  }
  const placed = [next]
  for (const frame of initial.slice().sort(byPosition)) {
    if (frame === old) continue
    let row = frame.y
    for (;;) {
      const collisions = placed.filter(other => overlaps(other, { ...frame, y: row }))
      if (!collisions.length) break
      row = Math.max(...collisions.map(other => other.y + other.h))
      if (row + frame.h > 161) return initial
    }
    const moved = row === frame.y ? frame : { ...frame, y: row }
    frames[initial.indexOf(frame)] = moved
    placed.push(moved)
  }
  return compact(frames, resize ? index : -1)
}
