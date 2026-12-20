/**
 * Small-text floor for the derived text roles (M-FE T01).
 *
 * WCAG asks 4.5:1 of small text. Secondary, muted and neutral-500 text are ink
 * alpha-composited or mixed over the page, and on a few shipped packs the
 * coefficients in theme-derivation land under that on the elevated surfaces.
 * The floor raises only the STRENGTH of the role (never hue, never surfaces) to
 * the smallest 0.001 step that clears SMALL_TEXT_FLOOR on every standard surface,
 * and only when full ink can clear it at all: a deliberately weak custom ink or
 * surface is the user's choice and is left exactly as derived. Shipped packs
 * carry contrast 0, so the contrast seed cannot tell a pack from a user choice;
 * the floor bounds the derived role, never the stored seed.
 */
type Rgb = { readonly red: number; readonly green: number; readonly blue: number }

const SMALL_TEXT_FLOOR = 4.55

/** Same rounding as theme-derivation's mixRgb (this file cannot import it: no import cycle). */
function mix(from: Rgb, to: Rgb, amount: number): Rgb {
  const channel = (a: number, b: number) => Math.min(255, Math.max(0, Math.round(a + (b - a) * amount)))
  return { red: channel(from.red, to.red), green: channel(from.green, to.green), blue: channel(from.blue, to.blue) }
}

function luminance(c: Rgb): number {
  const f = (raw: number) => {
    const v = raw / 255
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * f(c.red) + 0.7152 * f(c.green) + 0.0722 * f(c.blue)
}

function ratio(a: Rgb, b: Rgb): number {
  const x = luminance(a)
  const y = luminance(b)
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}

/** `opaqueOver` null: ink composited at `value` alpha; otherwise an opaque mix over that colour. */
function floorStrength(ink: Rgb, strength: number, surfaces: readonly Rgb[], opaqueOver: Rgb | null): number {
  const clears = (value: number) =>
    surfaces.every((surface) => {
      const fg = opaqueOver
        ? mix(opaqueOver, ink, value)
        : {
            red: ink.red * value + surface.red * (1 - value),
            green: ink.green * value + surface.green * (1 - value),
            blue: ink.blue * value + surface.blue * (1 - value),
          }
      return ratio(fg, surface) >= SMALL_TEXT_FLOOR
    })
  const start = Math.min(1, Math.max(0, strength))
  if (clears(start) || !clears(1)) return strength
  let low = Math.round(start * 1000)
  let high = 1000
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2)
    if (clears(mid / 1000)) high = mid
    else low = mid
  }
  return high / 1000
}

/** Floor small-text roles on painted surfaces; the first surface is the page. */
export function floorSmallTextRoles(
  ink: Rgb,
  surfaces: readonly [Rgb, ...Rgb[]],
  strengths: { readonly secondary: number; readonly muted: number; readonly neutral500: number },
): { readonly secondary: number; readonly muted: number; readonly neutral500: number } {
  const [page] = surfaces
  return {
    muted: floorStrength(ink, strengths.muted, surfaces, null),
    neutral500: floorStrength(ink, strengths.neutral500, surfaces, page),
    secondary: floorStrength(ink, strengths.secondary, surfaces, null),
  }
}
