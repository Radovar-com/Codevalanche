/**
 * Codevalanche Companion — the pixel art itself.
 *
 * WHY THE ART IS DATA AND NOT A PNG. A companion that ships as an image has to
 * ship at one size, in one theme, and at whatever the packer's scaler did to
 * it; every one of those is a way for a 16x16 creature to arrive blurry. Here
 * a pet is a grid of characters, one character per LOGICAL pixel, and the
 * renderer turns the grid into one SVG path per colour on a 16x16 viewBox with
 * `shape-rendering: crispEdges`. The browser then scales integers, so the pet
 * is exactly as sharp at 48px as at 64px, in either theme, on any DPI.
 *
 * WHY EYES ARE SEPARATE FROM THE BODY. Blinking, looking around and squinting
 * are the difference between a sprite and a creature, and they are all eye
 * changes. Keeping the eyes out of the body grid means one body drawing per
 * pet instead of one per expression, and it makes "look left" an integer
 * offset rather than a redrawn frame.
 *
 * INVARIANTS THE TEST ENFORCES (companion-pet-sprites.test.mts): every row of
 * every body is exactly `size` characters, every non-'.' character exists in
 * that pet's palette, every eye/pupil pixel lands inside the grid, and every
 * palette entry is a six-digit hex colour. A sprite that violates any of these
 * is a red test, never a silently mangled pet.
 */

/** Transparent cell. Chosen because it cannot be confused with a palette key. */
const COMPANION_TRANSPARENT_INK = "."

/** Logical pixel size of every built-in pet. */
export const COMPANION_SPRITE_SIZE = 16

type CompanionPalette = Readonly<Record<string, string>>

/** [x, y] in logical pixels, top-left origin. */
type CompanionPoint = readonly [x: number, y: number]

export type CompanionPetSprite = {
  readonly size: number
  readonly palette: CompanionPalette
  /** One string per row; one character per logical pixel. */
  readonly body: readonly string[]
  /** Filled with `eyeInk` while the eyes are open. */
  readonly eyes: readonly CompanionPoint[]
  /** Filled with `pupilInk`; shifted horizontally when the pet looks around. */
  readonly pupils: readonly CompanionPoint[]
  /** Drawn with `pupilInk` instead of the eyes while the pet blinks or sleeps. */
  readonly eyelids: readonly CompanionPoint[]
  readonly eyeInk: string
  readonly pupilInk: string
}

/**
 * A decoration is drawn in world space and never moves with the body: the "!"
 * of a pending approval must stay put while the pet bounces underneath it.
 */
export type CompanionDecorationPixel = {
  readonly x: number
  readonly y: number
  readonly color: string
}

export const COMPANION_DECORATION_COLORS = {
  alert: "#f59e0b",
  spark: "#fde68a",
  sleep: "#93c5fd",
} as const

export type CompanionRenderedPath = {
  readonly color: string
  readonly d: string
}

export type CompanionSpriteFrame = {
  /** Whole-body offset in logical pixels. Integers only, so nothing blurs. */
  readonly dx: number
  readonly dy: number
  readonly eyes: "open" | "closed"
  /** Where the pupils look, in logical pixels. */
  readonly pupilDx: number
  readonly pupilDy: number
  readonly decoration: readonly CompanionDecorationPixel[]
}

export function createCompanionSpriteFrame(
  overrides: Partial<CompanionSpriteFrame> = {},
): CompanionSpriteFrame {
  return {
    dx: 0,
    dy: 0,
    eyes: "open",
    pupilDx: 0,
    pupilDy: 0,
    decoration: [],
    ...overrides,
  }
}

/** One filled logical pixel as an SVG sub-path. */
function pixelPath(x: number, y: number): string {
  return `M${x} ${y}h1v1h-1z`
}

/**
 * Renders one frame as at most (palette size + decoration colours) SVG paths.
 *
 * WHY PATHS AND NOT RECTS. A 16x16 pet is up to 256 nodes. As `<rect>` elements
 * that is 256 React children reconciled on every animation tick; as one `<path>`
 * per colour it is six. The pet animates at 8 frames a second next to a text
 * box the user is typing into, so the cheap shape is the correct shape.
 */
export function renderCompanionSpriteFrame(
  sprite: CompanionPetSprite,
  frame: CompanionSpriteFrame,
): readonly CompanionRenderedPath[] {
  const byColor = new Map<string, string[]>()
  const push = (color: string, x: number, y: number) => {
    if (x < 0 || y < 0 || x >= sprite.size || y >= sprite.size) return
    const existing = byColor.get(color)
    if (existing) existing.push(pixelPath(x, y))
    else byColor.set(color, [pixelPath(x, y)])
  }

  for (let y = 0; y < sprite.body.length; y += 1) {
    const row = sprite.body[y] ?? ""
    for (let x = 0; x < row.length; x += 1) {
      const ink = row[x] ?? COMPANION_TRANSPARENT_INK
      if (ink === COMPANION_TRANSPARENT_INK) continue
      const color = sprite.palette[ink]
      if (!color) continue
      push(color, x + frame.dx, y + frame.dy)
    }
  }

  if (frame.eyes === "open") {
    for (const [x, y] of sprite.eyes) {
      push(sprite.palette[sprite.eyeInk] ?? "#ffffff", x + frame.dx, y + frame.dy)
    }
    for (const [x, y] of sprite.pupils) {
      push(
        sprite.palette[sprite.pupilInk] ?? "#000000",
        x + frame.dx + frame.pupilDx,
        y + frame.dy + frame.pupilDy,
      )
    }
  } else {
    for (const [x, y] of sprite.eyelids) {
      push(sprite.palette[sprite.pupilInk] ?? "#000000", x + frame.dx, y + frame.dy)
    }
  }

  for (const pixel of frame.decoration) {
    push(pixel.color, pixel.x, pixel.y)
  }

  return [...byColor.entries()].map(([color, parts]) => ({ color, d: parts.join("") }))
}

// ---------------------------------------------------------------------------
// The gallery. Nine originals; every one drawn here, pixel by pixel.
// ---------------------------------------------------------------------------

/**
 * Two eyes, each a 2x2 white block, with a one-pixel pupil in the lower half.
 * Written as a helper because nine pets with hand-placed eye coordinates is
 * nine chances to put one eye a pixel lower than the other.
 */
function twoEyes(
  leftX: number,
  rightX: number,
  topY: number,
): Pick<CompanionPetSprite, "eyes" | "pupils" | "eyelids"> {
  const block = (x: number): CompanionPoint[] => [
    [x, topY],
    [x + 1, topY],
    [x, topY + 1],
    [x + 1, topY + 1],
  ]
  return {
    eyes: [...block(leftX), ...block(rightX)],
    // Pupils face slightly inward, which is what reads as "looking at you".
    pupils: [
      [leftX + 1, topY + 1],
      [rightX, topY + 1],
    ],
    // A closed eye is a one-pixel lash line across the eye's own width.
    eyelids: [
      [leftX, topY + 1],
      [leftX + 1, topY + 1],
      [rightX, topY + 1],
      [rightX + 1, topY + 1],
    ],
  }
}

/** A hooded ninja. The persisted crownling ID keeps existing preferences and scores. */
const NINJA: CompanionPetSprite = {
  size: COMPANION_SPRITE_SIZE,
  palette: {
    o: "#17252e",
    b: "#425563",
    l: "#718995",
    d: "#2c3b47",
    y: "#7de0ce",
    Y: "#3a9d91",
    w: "#f1f6e9",
    p: "#18252c",
  },
  body: [
    "................",
    "......oooo......",
    "....oolllboo....",
    "...ollbbbbbbo...",
    "...obbbbbbbbo...",
    "..YyyyyyyyyyYy..",
    ".yyobooooooboY..",
    ".Y.oboooooobo.y.",
    "...oddddddddo...",
    "....oddldddo....",
    "...obYyyYdbbo...",
    "..olbdYbdddblo..",
    "...oodYbddoo....",
    "....obboobbo....",
    "...olddoodddo...",
    "................",
  ],
  eyeInk: "w",
  pupilInk: "p",
  ...twoEyes(4, 10, 6),
}

/** A water drop that has never once been in a hurry. */
const DRIP: CompanionPetSprite = {
  size: COMPANION_SPRITE_SIZE,
  palette: {
    o: "#0b3550",
    b: "#2fa8e0",
    l: "#9fe4ff",
    d: "#1b6f9c",
    w: "#ffffff",
    p: "#08283c",
  },
  body: [
    "................",
    ".......oo.......",
    "......obbo......",
    "......obbo......",
    ".....obbbbo.....",
    ".....obllbo.....",
    "....obbbbbbo....",
    "...obbbbbbbbo...",
    "..obbbbbbbbbbo..",
    "..obbbbbbbbbbo..",
    "..obbbbbbbbbbo..",
    "..obbbbbbbbbbo..",
    "...obbbbbbbbo...",
    "....oddddddo....",
    ".....oooooo.....",
    "................",
  ],
  eyeInk: "w",
  pupilInk: "p",
  ...twoEyes(4, 10, 8),
}

/** A small flame with opinions about how fast a build ought to be. */
const EMBER: CompanionPetSprite = {
  size: COMPANION_SPRITE_SIZE,
  palette: {
    o: "#5a1a05",
    b: "#ff8a2b",
    l: "#ffd166",
    d: "#d94f0a",
    w: "#ffffff",
    p: "#3d1103",
  },
  body: [
    "................",
    ".......oo.......",
    "......oldo......",
    ".....olldo......",
    ".....ollddo.....",
    "....ollbbdo.....",
    "....ollbbbdo....",
    "...ollbbbbbdo...",
    "..ollbbbbbbbdo..",
    "..obbbbbbbbbdo..",
    "..obbbbbbbbbdo..",
    "..obbbbbbbbbdo..",
    "...obbbbbbbdo...",
    "....oddddddo....",
    ".....oooooo.....",
    "................",
  ],
  eyeInk: "w",
  pupilInk: "p",
  ...twoEyes(4, 10, 9),
}

/** An owl who read the whole diff before you asked. */
const HOOT: CompanionPetSprite = {
  size: COMPANION_SPRITE_SIZE,
  palette: {
    o: "#2b1d10",
    b: "#a97b4f",
    l: "#d8b183",
    d: "#6f4a28",
    y: "#f5c542",
    w: "#ffffff",
    p: "#1a1109",
  },
  body: [
    "................",
    "....o......o....",
    "....oo....oo....",
    "....obo..obo....",
    "....oooooooo....",
    "...obbbbbbbbo...",
    "..obbbbbbbbbbo..",
    "..obbbbbbbbbbo..",
    "..obbbbbyybbbo..",
    "..obbbbbbybbbo..",
    "..obllbbbbbbbo..",
    "..obllbbbbbbbo..",
    "...obbbbbbbbo...",
    "....oooooooo....",
    ".....y.yy.y.....",
    "................",
  ],
  eyeInk: "w",
  pupilInk: "p",
  ...twoEyes(4, 10, 6),
}

/** A rock. Nothing has ever worried it. Nothing ever will. */
const BOULDER: CompanionPetSprite = {
  size: COMPANION_SPRITE_SIZE,
  palette: {
    o: "#2a2a2e",
    b: "#7b7b85",
    l: "#a9a9b4",
    d: "#4e4e57",
    w: "#ffffff",
    p: "#1c1c20",
  },
  body: [
    "................",
    "................",
    "................",
    "................",
    ".....oooooo.....",
    "...oollbbbboo...",
    "..ollbbbbbbbdo..",
    "..olbbbbbbbbdo..",
    ".olbbbbbbbbbbdo.",
    ".obbbbbbbbbbbdo.",
    ".obbbbbbbbbbbdo.",
    ".obbbbbbbbbbbdo.",
    ".oddddddddddddo.",
    "..oooooooooooo..",
    "................",
    "................",
  ],
  eyeInk: "w",
  pupilInk: "p",
  ...twoEyes(4, 10, 8),
}

/** A sprout in a pot. Grows a little every time a test goes green. */
const SPROUT: CompanionPetSprite = {
  size: COMPANION_SPRITE_SIZE,
  palette: {
    o: "#173d1e",
    b: "#4caf50",
    l: "#8fe08f",
    d: "#2e7d32",
    e: "#8d6e63",
    E: "#5d4037",
    w: "#ffffff",
    p: "#12301a",
  },
  body: [
    "................",
    ".....o....o.....",
    "....oll.dllo....",
    "...obbb.dbbbo...",
    "....obb.dbbo....",
    "........d.......",
    ".....oooooo.....",
    "....oeeeeeeo....",
    "....oeeeeeeo....",
    "....oeeeeeeo....",
    "....oeeeeeeo....",
    "....oEEEEEEo....",
    ".....oooooo.....",
    "................",
    "................",
    "................",
  ],
  eyeInk: "w",
  pupilInk: "p",
  ...twoEyes(5, 9, 8),
}

/** Three boxes that agreed to be one robot. The top one does the talking. */
const STACKBOT: CompanionPetSprite = {
  size: COMPANION_SPRITE_SIZE,
  palette: {
    o: "#1b2030",
    b: "#8892a6",
    l: "#c3cbd9",
    d: "#5a6478",
    g: "#4ade80",
    w: "#ffffff",
    p: "#11151f",
  },
  body: [
    "................",
    "......o..o......",
    "....oooooooo....",
    "....obbbbbbo....",
    "....obbbbbbo....",
    "....obbbbbbo....",
    "....oooooooo....",
    "..oooooooooooo..",
    "..obbbbbbbbbbo..",
    "..obggbbbbbbbo..",
    "..obbbbbbbbbbo..",
    "..oooooooooooo..",
    "...oooooooooo...",
    "...obbbbbbbbo...",
    "...oooooooooo...",
    "................",
  ],
  eyeInk: "w",
  pupilInk: "p",
  ...twoEyes(5, 9, 3),
}

/** The blue-screen gremlin. Turns up exactly when the build does not. */
const GREMLIN: CompanionPetSprite = {
  size: COMPANION_SPRITE_SIZE,
  palette: {
    o: "#0a2a5e",
    b: "#1e5fbf",
    l: "#7fb0f5",
    d: "#0e3d85",
    w: "#ffffff",
    p: "#061c40",
  },
  body: [
    "................",
    "...o........o...",
    "...oo......oo...",
    "..oooooooooooo..",
    "..obbbbbbbbbbo..",
    "..obbbbbbbbbbo..",
    "..obbbbbbbbbbo..",
    "..obbbbbbbbbbo..",
    "..obboooooobbo..",
    "..obbbbbbbbbbo..",
    "..oooooooooooo..",
    "....oo....oo....",
    "....oo....oo....",
    "................",
    "................",
    "................",
  ],
  eyeInk: "w",
  pupilInk: "p",
  ...twoEyes(4, 10, 5),
}

/** A ghost with no signal. Still shows up. Still cheers. */
const NULLGHOST: CompanionPetSprite = {
  size: COMPANION_SPRITE_SIZE,
  palette: {
    o: "#3a3a4a",
    b: "#c9c9dd",
    l: "#ffffff",
    d: "#9a9ab0",
    w: "#ffffff",
    p: "#2a2a36",
  },
  body: [
    "................",
    ".....oooooo.....",
    "...oollbbbboo...",
    "..ollbbbbbbbbo..",
    "..olbbbbbbbbbo..",
    "..obbbbbbbbbbo..",
    "..obbbbbbbbbbo..",
    "..obbbbbbbbbbo..",
    "..obbbbbbbbbbo..",
    "..obbbbbbbbbbo..",
    "..obbbbbbbbbbo..",
    "..obbbbbbbbbbo..",
    "..obbbbbbbbbbo..",
    "..obbobbbbobbo..",
    "..ooo.oooo.ooo..",
    "................",
  ],
  eyeInk: "w",
  pupilInk: "p",
  ...twoEyes(4, 10, 5),
}

export const COMPANION_PET_SPRITES: Readonly<Record<string, CompanionPetSprite>> = {
  crownling: NINJA,
  drip: DRIP,
  ember: EMBER,
  hoot: HOOT,
  boulder: BOULDER,
  sprout: SPROUT,
  stackbot: STACKBOT,
  gremlin: GREMLIN,
  nullghost: NULLGHOST,
}

export function getCompanionPetSprite(petId: string): CompanionPetSprite | null {
  return COMPANION_PET_SPRITES[petId] ?? null
}

export type CompanionSpriteDefect = {
  readonly petId: string
  readonly problem: string
}

/**
 * Every way a hand-drawn grid can be wrong, checked in one pass.
 *
 * This exists so that a mistyped row is a named test failure ("crownling row 7
 * is 15 pixels wide") instead of a pet that renders with one column missing and
 * nobody notices until the owner looks at the real binary.
 */
export function inspectCompanionPetSprites(
  sprites: Readonly<Record<string, CompanionPetSprite>> = COMPANION_PET_SPRITES,
): readonly CompanionSpriteDefect[] {
  const defects: CompanionSpriteDefect[] = []
  for (const [petId, sprite] of Object.entries(sprites)) {
    if (sprite.body.length !== sprite.size) {
      defects.push({ petId, problem: `has ${sprite.body.length} rows, expected ${sprite.size}` })
    }
    for (const [ink, color] of Object.entries(sprite.palette)) {
      if (ink.length !== 1) defects.push({ petId, problem: `palette key "${ink}" is not a single character` })
      if (ink === COMPANION_TRANSPARENT_INK) defects.push({ petId, problem: `palette claims the transparent ink` })
      if (!/^#[0-9a-f]{6}$/.test(color)) defects.push({ petId, problem: `palette["${ink}"] = "${color}" is not a six-digit hex colour` })
    }
    sprite.body.forEach((row, y) => {
      if (row.length !== sprite.size) {
        defects.push({ petId, problem: `row ${y} is ${row.length} pixels wide, expected ${sprite.size}` })
      }
      for (const ink of row) {
        if (ink === COMPANION_TRANSPARENT_INK) continue
        if (!sprite.palette[ink]) defects.push({ petId, problem: `row ${y} uses ink "${ink}" which is not in the palette` })
      }
    })
    const inside = ([x, y]: CompanionPoint) => x >= 0 && y >= 0 && x < sprite.size && y < sprite.size
    for (const point of [...sprite.eyes, ...sprite.pupils, ...sprite.eyelids]) {
      if (!inside(point)) defects.push({ petId, problem: `eye pixel ${point.join(",")} falls outside the grid` })
    }
    if (!sprite.palette[sprite.eyeInk]) defects.push({ petId, problem: `eyeInk "${sprite.eyeInk}" is not in the palette` })
    if (!sprite.palette[sprite.pupilInk]) defects.push({ petId, problem: `pupilInk "${sprite.pupilInk}" is not in the palette` })
  }
  return defects
}
