export type AsciiCanvasVariant = "aurora" | "knot" | "tunnel" | "terrain" | "helix" | "flux" | "avalanche"
export const ASCII_MAX_GLYPHS = 7200
const ASCII_MAX_BACKING_PIXELS = 2_000_000
const GLYPHS = " -:=+*xoO0#%@"
const TAU = Math.PI * 2
const RIPPLE_SECONDS = 1.2
const finiteSize = (value: number) => Number.isFinite(value) ? Math.max(0, Math.min(32768, value)) : 0
export function asciiBackingSize(cssWidth: number, cssHeight: number, dpr: number) {
  const width = finiteSize(cssWidth), height = finiteSize(cssHeight)
  if (!width || !height) return { width: 0, height: 0, scale: 1 }
  const scale = Math.min(2, Math.max(1, Number.isFinite(dpr) ? dpr : 1), 4096 / width, 4096 / height, Math.sqrt(ASCII_MAX_BACKING_PIXELS / (width * height)))
  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)), scale }
}
/** The glyph grid always covers the whole surface; cells grow on large screens so the glyph budget holds. */
export function asciiGrid(width: number, height: number) {
  width = finiteSize(width); height = finiteSize(height)
  const factor = Math.max(1, Math.sqrt(width * height / (8 * 12 * ASCII_MAX_GLYPHS)))
  const cellWidth = Math.max(8, Math.ceil(8 * factor)), cellHeight = Math.max(12, Math.ceil(12 * factor))
  const columns = Math.min(ASCII_MAX_GLYPHS, Math.max(1, Math.ceil(width / cellWidth)))
  const rows = Math.max(1, Math.min(Math.floor(ASCII_MAX_GLYPHS / columns), Math.ceil(height / cellHeight)))
  return { columns, rows, cellWidth, cellHeight }
}

function knotGeometry() {
  const points: number[] = []
  const curve = (u: number) => [(2 + .65 * Math.cos(3 * u)) * Math.cos(2 * u) / 2.35, (2 + .65 * Math.cos(3 * u)) * Math.sin(2 * u) / 2.35, .65 * Math.sin(3 * u)]
  for (let i = 0; i < 540; i++) {
    const u = i / 540 * TAU, a = curve(u), b = curve(u + .001)
    let tx = b[0]! - a[0]!, ty = b[1]! - a[1]!, tz = b[2]! - a[2]!
    const length = Math.hypot(tx, ty, tz); tx /= length; ty /= length; tz /= length
    const nl = Math.hypot(tx, ty), nx = -ty / nl, ny = tx / nl
    const bx = -tz * ny, by = tz * nx, bz = tx * ny - ty * nx
    for (let j = 0; j < 40; j++) {
      const v = j / 40 * TAU, cv = Math.cos(v), sv = Math.sin(v)
      const x = nx * cv + bx * sv, y = ny * cv + by * sv, z = bz * sv
      points.push(a[0]! + x * .2, a[1]! + y * .2, a[2]! + z * .2, x, y, z, j < 13 ? 1 : 0)
    }
  }
  return new Float32Array(points)
}
/** The helix lies along the x axis so it stretches across the whole width. */
function helixGeometry() {
  const points: number[] = []
  for (let side = 0; side < 2; side++) for (let i = 0; i < 300; i++) {
    const x = i / 299 * 3.2 - 1.6, angle = x * 4.2 + side * Math.PI, c = Math.cos(angle), s = Math.sin(angle)
    for (let j = 0; j < 16; j++) {
      const v = j / 16 * TAU, cv = Math.cos(v), sv = Math.sin(v)
      points.push(x + .09 * sv, c * (.78 + .11 * cv), s * (.78 + .11 * cv), sv, c * cv, s * cv, side)
    }
    if (side === 0 && i % 20 === 0) for (let k = -22; k <= 22; k++) for (let thickness = -1; thickness <= 1; thickness++) {
      const r = k / 22 * .78
      points.push(x + thickness * .02, c * r, s * r, .6, .8, 0, 0)
    }
  }
  return new Float32Array(points)
}
// Shared immutable geometry and trigonometric tables; never regenerated per frame.
const KNOT = knotGeometry(), HELIX = helixGeometry()
const FLOW = new Float32Array(360 * 2)
const CIRCLE = new Float32Array(720 * 2), ARC = new Float32Array(360 * 3), RIBBON = new Float32Array(300 * 5)
for (let i = 0; i < 720; i++) { CIRCLE[i * 2] = Math.cos(i / 720 * TAU); CIRCLE[i * 2 + 1] = Math.sin(i / 720 * TAU) }
for (let i = 0; i < 360; i++) { FLOW[i * 2] = Math.sin(i * .06); FLOW[i * 2 + 1] = Math.cos(i * .06); const angle = i / 359 * Math.PI; ARC[i * 3] = Math.cos(angle); ARC[i * 3 + 1] = Math.sin(angle); ARC[i * 3 + 2] = Math.sin(angle * 2) }
for (let i = 0; i < 300; i++) { const x = i / 299 * 3.4 - 1.7; RIBBON[i * 5] = x; RIBBON[i * 5 + 1] = Math.sin(x * 2.3); RIBBON[i * 5 + 2] = Math.cos(x * 2.3); RIBBON[i * 5 + 3] = Math.sin(x * 4.1); RIBBON[i * 5 + 4] = Math.cos(x * 4.1) }
const TUNNEL_RINGS = 30, TUNNEL_RAYS = 18, TUNNEL_STEPS = 240
/** Avalanche: fixed flakes (start x, phase, speed, drift) from a seeded generator, so every run draws the same snowfall. */
const AVALANCHE_FLAKE_COUNT = 420
const AVALANCHE_FLAKES = new Float32Array(AVALANCHE_FLAKE_COUNT * 4)
{
  let seed = 0x2f6b1d
  const next = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 }
  for (let i = 0; i < AVALANCHE_FLAKE_COUNT; i++) { AVALANCHE_FLAKES[i * 4] = next() * 1.1 - .2; AVALANCHE_FLAKES[i * 4 + 1] = next(); AVALANCHE_FLAKES[i * 4 + 2] = .45 + next() * 1.1; AVALANCHE_FLAKES[i * 4 + 3] = .12 + next() * .3 }
}
/** The slope's crest as a fraction of the surface height, for x as a fraction of its width: high on the inline start, running down to the end. */
function asciiAvalancheRidge(u: number) {
  return .74 + .16 * Math.abs(u - .3) + .03 * Math.sin(u * 9) - (u > .62 ? .1 * (u - .62) : 0)
}

/** Owns reusable raster buffers and a two-ink glyph atlas. draw() allocates no arrays or objects. */
export function createAsciiCanvasRenderer(context: CanvasRenderingContext2D, atlas: HTMLCanvasElement, variant: AsciiCanvasVariant) {
  const atlasContext = atlas.getContext("2d")
  let width = 0, height = 0, columns = 1, rows = 1, cellWidth = 1, cellHeight = 1
  let depths = new Float32Array(1), lights = new Float32Array(1), inks = new Uint8Array(1)
  let direction: "ltr" | "rtl" = "ltr", quietZone = true
  let ink = "", accent = "", tileWidth = 1, tileHeight = 1, atlasRatio = 1
  let ca = 1, sa = 0, cb = 1, sb = 0, scale = 1, centerX = 0, centerY = 0
  const tunnelCos = new Float32Array(TUNNEL_STEPS), tunnelSin = new Float32Array(TUNNEL_STEPS)
  const rebuildAtlas = () => {
    if (!atlasContext || !ink || !accent) return
    tileWidth = Math.max(1, Math.ceil(cellWidth * atlasRatio)); tileHeight = Math.max(1, Math.ceil(cellHeight * atlasRatio))
    atlas.width = tileWidth * GLYPHS.length; atlas.height = tileHeight * 2
    atlasContext.font = `500 ${Math.min(17, cellHeight * .86) * atlasRatio}px ui-monospace, SFMono-Regular, Consolas, monospace`
    atlasContext.textAlign = "center"; atlasContext.textBaseline = "middle"
    for (let tone = 0; tone < 2; tone++) {
      atlasContext.fillStyle = tone ? accent : ink
      for (let i = 0; i < GLYPHS.length; i++) atlasContext.fillText(GLYPHS[i]!, (i + .5) * tileWidth, (tone + .5) * tileHeight)
    }
  }
  const pixel = (x: number, y: number, depth: number, light: number, tint: number) => {
    const column = Math.floor(x / cellWidth), row = Math.floor(y / cellHeight)
    if (column < 0 || column >= columns || row < 0 || row >= rows) return
    const index = row * columns + column
    if (depth <= depths[index]!) return
    depths[index] = depth; lights[index] = Math.max(.08, Math.min(1, light)); inks[index] = tint
  }
  const point = (x: number, y: number, z: number, nx: number, ny: number, nz: number, tint: number) => {
    const rx = x * ca + z * sa, rz = z * ca - x * sa
    const ry = y * cb - rz * sb, depth = rz * cb + y * sb
    const nrx = nx * ca + nz * sa, nrz = nz * ca - nx * sa
    const nry = ny * cb - nrz * sb, nrdepth = nrz * cb + ny * sb
    const perspective = 3.4 / (3.7 - depth * .45)
    const light = .2 + .8 * Math.max(0, nrx * -.28 + nry * .45 + nrdepth * .8)
    pixel(centerX + rx * scale * perspective, centerY - ry * scale * perspective, depth, light, tint && light > .5 ? 1 : 0)
  }
  return {
    resize(nextWidth: number, nextHeight: number, ratio: number) {
      width = finiteSize(nextWidth); height = finiteSize(nextHeight)
      context.imageSmoothingEnabled = false
      const grid = asciiGrid(width, height); columns = grid.columns; rows = grid.rows; cellWidth = grid.cellWidth; cellHeight = grid.cellHeight
      const count = columns * rows
      if (depths.length !== count) { depths = new Float32Array(count); lights = new Float32Array(count); inks = new Uint8Array(count) }
      atlasRatio = Math.min(2, Math.max(1, ratio)); rebuildAtlas()
    },
    setDirection(nextDirection: "ltr" | "rtl") { direction = nextDirection },
    /** A readable zone at the bottom inline start, for surfaces that lay text over a full-strength canvas (Vitrina cards). Backdrops behind a whole conversation run at low opacity and turn it off. */
    setQuietZone(enabled: boolean) { quietZone = enabled },
    setPalette(nextInk: string, nextAccent: string) { if (nextInk !== ink || nextAccent !== accent) { ink = nextInk; accent = nextAccent; rebuildAtlas() } },
    draw(seconds: number, pointerX = NaN, pointerY = NaN, rippleX = NaN, rippleY = NaN, rippleAge = Infinity) {
      context.clearRect(0, 0, width, height)
      if (!width || !height || !atlasContext || !ink) return
      depths.fill(-Infinity); lights.fill(0); inks.fill(0)
      centerX = width * .5; centerY = height * .5
      // Every scene is sized from the surface it covers, so it fills a 4K monitor and a narrow pane alike.
      scale = variant === "knot" ? Math.min(width * .47, height * .64)
        : variant === "helix" ? Math.min(width * .32, height * .72)
        : variant === "aurora" ? Math.max(width * .31, height * .5)
        : variant === "terrain" ? Math.max(width * .42, height * .78)
        : Math.max(width * .3, height * .52)
      const yaw = variant === "terrain" ? -.22 + Math.sin(seconds * .08) * .07 : variant === "aurora" ? .05 : variant === "helix" ? .12 + Math.sin(seconds * .1) * .1 : .45 + seconds * .14
      const pitch = variant === "terrain" ? .95 : variant === "helix" ? .2 : variant === "aurora" ? .18 : variant === "knot" ? .38 : .48
      // Live parallax: the shape leans gently toward the pointer.
      const leanX = Number.isFinite(pointerX) && width ? (pointerX / width - .5) * .4 : 0, leanY = Number.isFinite(pointerY) && height ? (pointerY / height - .5) * .25 : 0
      ca = Math.cos(yaw + leanX); sa = Math.sin(yaw + leanX); cb = Math.cos(pitch + leanY); sb = Math.sin(pitch + leanY)
      if (variant === "knot") {
        for (let i = 0; i < KNOT.length; i += 7) point(KNOT[i]!, KNOT[i + 1]!, KNOT[i + 2]!, KNOT[i + 3]!, KNOT[i + 4]!, KNOT[i + 5]!, KNOT[i + 6]!)
      } else if (variant === "helix") {
        // The strands roll around their own axis while the whole helix leans with the pointer.
        const roll = seconds * .35, cr = Math.cos(roll), sr = Math.sin(roll)
        for (let i = 0; i < HELIX.length; i += 7) {
          const y = HELIX[i + 1]!, z = HELIX[i + 2]!, ny = HELIX[i + 4]!, nz = HELIX[i + 5]!
          point(HELIX[i]!, y * cr - z * sr, y * sr + z * cr, HELIX[i + 3]!, ny * cr - nz * sr, ny * sr + nz * cr, HELIX[i + 6]!)
        }
      } else if (variant === "aurora") {
        for (let ribbon = 0; ribbon < 4; ribbon++) {
          const phase = seconds * .2 + ribbon * .9, cp = Math.cos(phase), sp = Math.sin(phase), cf = Math.cos(phase * .7), sf = Math.sin(phase * .7)
          for (let i = 0; i < RIBBON.length; i += 5) {
            const wave = RIBBON[i + 1]! * cp + RIBBON[i + 2]! * sp, fold = RIBBON[i + 3]! * cf + RIBBON[i + 4]! * sf
            for (let strip = 0; strip < 22; strip++) {
              const v = strip / 21 - .5
              point(RIBBON[i]!, wave * .3 + (ribbon - 1.5) * .5 + v * .34, fold * .3 + v * .4, wave * .2, .4 + v, .8 - Math.abs(v), ribbon % 2 ? 1 : 0)
            }
          }
        }
      } else if (variant === "terrain") {
        // Topographic map: every cell is mapped back onto the ground plane, so the contours
        // are continuous, cover the whole surface and stay one glyph wide.
        const t = seconds * .1, t2 = seconds * .13, denominator = 3.4 * sb
        for (let row = 0; row < rows; row++) for (let column = 0; column < columns; column++) {
          const sx = (column + .5) * cellWidth, sy = (row + .5) * cellHeight
          const v = (sy - centerY) / scale, rz = 3.7 * v / (denominator + .45 * cb * v)
          const perspective = 3.4 / (3.7 - rz * cb * .45), rx = (sx - centerX) / (scale * perspective)
          const x = rx * ca - rz * sa, z = rz * ca + rx * sa
          const mound = .7 * Math.exp(-((x + .25) ** 2 * 1.6 + (z - .1) ** 2 * 1.5)) + .45 * Math.exp(-((x - 1) ** 2 * 2.2 + (z + .5) ** 2 * 2.4))
          const y = .17 * Math.sin(x * 3.8 + t) + .15 * Math.cos(z * 4.2 + t2) + mound
          const dx = .65 * Math.cos(x * 3.8 + t) - mound * 3 * (x + .25), dz = -.63 * Math.sin(z * 4.2 + t2) - mound * 3 * (z - .1)
          const level = (y + 2) * 11, fraction = level - Math.floor(level)
          const slope = Math.sqrt(dx * dx + dz * dz), band = Math.min(.5, Math.max(.14, slope * 11 * cellHeight / (scale * perspective) * .55))
          const far = Math.max(0, Math.min(1, 1 - (rz + .3) * .45))
          if (fraction > 1 - band) pixel(sx, sy, 1, .3 + far * .35 + slope * .12, slope > 1.1 ? 1 : 0)
          else pixel(sx, sy, 0, .08 + far * .12, 0)
        }
      } else if (variant === "avalanche") {
        // The slope: every cell under the crest is mountain, denser the deeper it sits; the crest itself is accent.
        const t = seconds * .2
        for (let column = 0; column < columns; column++) {
          const sx = (column + .5) * cellWidth, crest = asciiAvalancheRidge(sx / width) * height
          for (let row = Math.max(0, Math.floor(crest / cellHeight)); row < rows; row++) {
            const sy = (row + .5) * cellHeight, depth = (sy - crest) / Math.max(1, height - crest)
            const grain = (Math.sin(sx * .013 + sy * .021) + Math.sin(sx * .007 - sy * .017 + t)) * .5
            if (grain + depth * .9 > .15) pixel(sx, sy, 0, .1 + depth * .3, depth < .07 ? 1 : 0)
          }
        }
        // The snow: each flake falls, meets the crest and slides down it, with a short trail behind.
        for (let i = 0; i < AVALANCHE_FLAKES.length; i += 4) {
          const progress = (seconds * AVALANCHE_FLAKES[i + 2]! * .07 + AVALANCHE_FLAKES[i + 1]!) % 1, drift = AVALANCHE_FLAKES[i + 3]!
          let x = (AVALANCHE_FLAKES[i]! + progress * drift) * width, y = (-.05 + progress * 1.25) * height
          const crest = asciiAvalancheRidge(x / width) * height
          const landed = y > crest - cellHeight * .5
          if (landed) { x += (y - crest) * 1.4; y = asciiAvalancheRidge(x / width) * height - cellHeight * .5 }
          if (x < 0 || x > width) continue
          pixel(x, y, 2, landed ? 1 : .55 + drift, landed ? 1 : 0)
          pixel(x - (landed ? cellWidth : drift * cellWidth * 2), y - (landed ? 0 : cellHeight), 1.5, landed ? .6 : .3, 0)
        }
      } else if (variant === "tunnel") {
        // The vanishing point drifts with the pointer; the outer rings run off every edge of the surface.
        const travel = seconds * .16 % 1
        const cx = centerX + (Number.isFinite(pointerX) ? (pointerX - centerX) * .25 : 0), cy = centerY + (Number.isFinite(pointerY) ? (pointerY - centerY) * .25 : 0)
        const reach = Math.max(width, height) * .62
        for (let ring = 0; ring < TUNNEL_RINGS; ring++) {
          const distance = (ring + travel) / TUNNEL_RINGS, radius = .02 + distance * distance * 1.3
          const twist = seconds * .08 + distance * .75, c = Math.cos(twist), s = Math.sin(twist)
          for (let i = 0; i < CIRCLE.length; i += 2) {
            const x = CIRCLE[i]! * c - CIRCLE[i + 1]! * s, y = CIRCLE[i]! * s + CIRCLE[i + 1]! * c
            const edge = 1 / Math.max(Math.abs(x) * .866 + Math.abs(y) * .5, Math.abs(y))
            pixel(cx + x * edge * radius * reach, cy + y * edge * radius * reach, distance, .2 + distance * .72, ring % 5 === 0 ? 1 : 0)
          }
        }
        for (let step = 0; step < TUNNEL_STEPS; step++) { const angle = seconds * .08 + step / (TUNNEL_STEPS - 1) * .75; tunnelCos[step] = Math.cos(angle); tunnelSin[step] = Math.sin(angle) }
        for (let ray = 0; ray < TUNNEL_RAYS; ray++) for (let step = 0; step < TUNNEL_STEPS; step++) {
          const distance = step / (TUNNEL_STEPS - 1), radius = .02 + distance * distance * 1.3, c = tunnelCos[step]!, s = tunnelSin[step]!, index = Math.floor(ray / TUNNEL_RAYS * 720) * 2
          const x = CIRCLE[index]! * c - CIRCLE[index + 1]! * s, y = CIRCLE[index]! * s + CIRCLE[index + 1]! * c, edge = 1 / Math.max(Math.abs(x) * .866 + Math.abs(y) * .5, Math.abs(y))
          pixel(cx + x * edge * radius * reach, cy + y * edge * radius * reach, distance + .001, .28 + distance * .65, ray % 3 === 0 ? 1 : 0)
        }
      } else {
        // Field lines stretch across the whole surface: x spans the width, y the height.
        const xs = width * .64, ys = height * .41
        const px = Number.isFinite(pointerX) ? (pointerX - centerX) / xs : 0, py = Number.isFinite(pointerY) ? -(pointerY - centerY) / ys : 0
        for (let loop = 0; loop < 14; loop++) {
          const phase = -seconds * .65 + loop * .4, cp = Math.cos(phase), sp = Math.sin(phase)
          for (let side = -1; side <= 1; side += 2) for (let i = 0; i < ARC.length; i += 3) {
            let x = -ARC[i]! * (.34 + ARC[i + 1]! * 1.05), y = side * (.14 + loop * .085) * ARC[i + 1]!
            if (Number.isFinite(pointerX)) { const dx = px - x, dy = py - y, pull = .22 / (1 + (dx * dx + dy * dy) * 3); x += dx * pull; y += dy * pull }
            const flow = i / 3 * 2, pulse = FLOW[flow]! * cp + FLOW[flow + 1]! * sp
            pixel(centerX + x * xs, centerY - y * ys, loop * .01 + pulse * .005, .35 + pulse * .28 + loop * .02, pulse > .5 ? 1 : 0)
          }
        }
      }
      const fadeX = Math.max(1, width * .07), fadeY = Math.max(1, height * .09), quietWidth = Math.min(width * .70, 248)
      for (let row = 0; row < rows; row++) for (let column = 0; column < columns; column++) {
        const index = row * columns + column
        if (depths[index] === -Infinity) continue
        const light = lights[index]!, glyph = Math.min(GLYPHS.length - 1, 2 + Math.floor(light * (GLYPHS.length - 3)))
        const x = column * cellWidth, y = row * cellHeight
        const cx = x + cellWidth * .5, cy = y + cellHeight * .5
        const inlineStart = direction === "rtl" ? width - x - cellWidth : x
        const foreground = quietZone ? Math.max(0, Math.min(1, (y - height * .57) / (height * .09))) * Math.max(0, Math.min(1, (quietWidth - inlineStart) / 48)) : 0
        let boost = 0
        if (Number.isFinite(pointerX)) { const dx = cx - pointerX, dy = cy - pointerY; boost += .45 / (1 + (dx * dx + dy * dy) / 9000) }
        if (rippleAge < RIPPLE_SECONDS) { const dx = cx - rippleX, dy = cy - rippleY, ring = (Math.sqrt(dx * dx + dy * dy) - rippleAge * 420) / 26; boost += Math.exp(-ring * ring) * (1 - rippleAge / RIPPLE_SECONDS) * .8 }
        // Fades into the surface at the edges instead of ending on a hard border.
        const edge = Math.min(1, Math.min(cx, width - cx) / fadeX, Math.min(cy, height - cy) / fadeY)
        context.globalAlpha = Math.min(1, (.14 + light * .52 + boost) * (1 - foreground * .94) * Math.max(0, edge))
        context.drawImage(atlas, glyph * tileWidth, inks[index]! * tileHeight, tileWidth, tileHeight, x, y, cellWidth, cellHeight)
      }
      context.globalAlpha = 1
    },
  }
}
