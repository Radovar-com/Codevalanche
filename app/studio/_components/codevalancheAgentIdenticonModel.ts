// Deterministic design picker for the agent identicons (the colorful "flower"
// glyphs that give every subagent a stable visual identity). Pure + DOM-free so
// the contract is unit-testable in the node harness; the SVG renderer lives in
// CodevalancheAgentIdenticon.tsx.

export type CodevalancheAgentIdenticonDesign = {
  paletteId: string
  petalFill: string
  centerFill: string
  shape: "flower" | "clover" | "pinwheel"
  petalCount: number
  rotationDeg: number
}

// Warm, saturated-but-soft families tuned for both the graphite studio theme and
// light mode (they sit on their own glyph, not on surfaces, so fixed hexes are
// safe — same rationale as chart/identicon colors everywhere).
const IDENTICON_PALETTES: ReadonlyArray<{ id: string; petal: string; center: string }> = [
  { id: "marigold", petal: "#F5A044", center: "#DD7A1D" },
  { id: "golden", petal: "#F2C14E", center: "#D99A2B" },
  { id: "coral", petal: "#F26D6D", center: "#D93B3B" },
  { id: "rose", petal: "#F58BB8", center: "#D9528F" },
  { id: "violet", petal: "#9D8FFF", center: "#6C5CFF" },
  { id: "sky", petal: "#5B9EF5", center: "#2F6FD8" },
  { id: "teal", petal: "#4FC8C4", center: "#2A9D98" },
  { id: "meadow", petal: "#5DC98A", center: "#2F9D62" },
]

const IDENTICON_SHAPES: ReadonlyArray<CodevalancheAgentIdenticonDesign["shape"]> = [
  "flower",
  "clover",
  "pinwheel",
]

// FNV-1a — tiny, stable, good spread for short ids.
function hashCodevalancheAgentIdenticonSeed(seed: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

export function pickCodevalancheAgentIdenticonDesign(seed: string): CodevalancheAgentIdenticonDesign {
  const hash = hashCodevalancheAgentIdenticonSeed(seed || "agent")
  const palette = IDENTICON_PALETTES[hash % IDENTICON_PALETTES.length]
  const shape = IDENTICON_SHAPES[(hash >>> 3) % IDENTICON_SHAPES.length]
  const petalCount = shape === "clover" ? 4 : (hash >>> 6) % 2 === 0 ? 6 : 8
  return {
    paletteId: palette.id,
    petalFill: palette.petal,
    centerFill: palette.center,
    shape,
    petalCount,
    rotationDeg: (hash >>> 9) % 45,
  }
}
