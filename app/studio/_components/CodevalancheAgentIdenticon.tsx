// Renders the deterministic agent identicon — a small organic "flower" glyph that
// gives every subagent a stable, friendly visual identity (rows of warm petaled
// marks instead of gray text). Same agent id → same glyph, across sessions and
// surfaces. Design selection lives in codevalancheAgentIdenticonModel.ts (pure, tested).

import { pickCodevalancheAgentIdenticonDesign } from "./codevalancheAgentIdenticonModel"

/**
 * Decorative by default (aria-hidden); pass a title for an accessible name when
 * the glyph stands alone.
 */
export function CodevalancheAgentIdenticon(input: {
  seed: string
  size?: number
  title?: string
  className?: string
}) {
  const design = pickCodevalancheAgentIdenticonDesign(input.seed)
  const size = input.size ?? 18
  const petals = []
  const step = 360 / design.petalCount

  for (let index = 0; index < design.petalCount; index += 1) {
    const angle = design.rotationDeg + index * step
    if (design.shape === "clover") {
      petals.push(
        <circle
          key={index}
          cx={12}
          cy={6.4}
          r={4.6}
          fill={design.petalFill}
          transform={`rotate(${angle} 12 12)`}
        />,
      )
    } else if (design.shape === "pinwheel") {
      petals.push(
        <ellipse
          key={index}
          cx={12}
          cy={6.6}
          rx={2.6}
          ry={4.6}
          fill={design.petalFill}
          transform={`rotate(${angle} 12 12) rotate(28 12 6.6)`}
        />,
      )
    } else {
      petals.push(
        <ellipse
          key={index}
          cx={12}
          cy={6.2}
          rx={3.1}
          ry={5}
          fill={design.petalFill}
          transform={`rotate(${angle} 12 12)`}
        />,
      )
    }
  }

  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      className={input.className}
      role={input.title ? "img" : undefined}
      aria-hidden={input.title ? undefined : true}
      data-identicon-palette={design.paletteId}
      data-identicon-shape={design.shape}
    >
      {input.title ? <title>{input.title}</title> : null}
      {petals}
      <circle cx={12} cy={12} r={design.shape === "clover" ? 3.4 : 3} fill={design.centerFill} />
    </svg>
  )
}
