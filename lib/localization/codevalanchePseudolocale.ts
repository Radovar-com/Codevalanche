/**
 * Pseudolocalization: a development lens, never a shipped language.
 *
 * It answers three questions at a glance, without waiting for a translator:
 *
 *   1. WHICH STRINGS SKIPPED THE BUNDLE? Anything still in plain ASCII on a
 *      pseudolocalized screen is hardcoded. This is the visual counterpart of
 *      the static hardcoded-string test — the test catches what it can parse,
 *      the lens catches the rest.
 *   2. WHAT CLIPS WHEN THE TEXT GROWS? German and Romanian routinely run 30-40%
 *      longer than English, so the padding below is not decoration; it is the
 *      layout budget made visible.
 *   3. WHERE ARE THE EDGES? The brackets mark the start and end of one string,
 *      which is how a sentence that was concatenated out of three fragments —
 *      untranslatable in most languages — becomes obvious.
 *
 * PLACEHOLDERS ARE NEVER TOUCHED. `{count}` has to survive verbatim or the
 * interpolation that follows silently drops the number.
 */

/** Minimum growth the expansion must produce, as a fraction of the original. */
export const CODEVALANCHE_PSEUDO_EXPANSION_RATIO = 0.4

const ACCENTS: Readonly<Record<string, string>> = Object.freeze({
  a: "á", b: "ƀ", c: "ç", d: "ð", e: "é", f: "ƒ", g: "ĝ", h: "ĥ", i: "í", j: "ĵ",
  k: "ķ", l: "ļ", m: "ɱ", n: "ñ", o: "ó", p: "þ", q: "ǫ", r: "ŕ", s: "š", t: "ţ",
  u: "ú", v: "ṽ", w: "ŵ", x: "ẋ", y: "ý", z: "ž",
  A: "Á", B: "Ɓ", C: "Ç", D: "Ð", E: "É", F: "Ƒ", G: "Ĝ", H: "Ĥ", I: "Í", J: "Ĵ",
  K: "Ķ", L: "Ļ", M: "Ɱ", N: "Ñ", O: "Ó", P: "Þ", Q: "Ǫ", R: "Ŕ", S: "Š", T: "Ţ",
  U: "Ú", V: "Ṽ", W: "Ŵ", X: "Ẋ", Y: "Ý", Z: "Ž",
})

const PLACEHOLDER = /\{[a-zA-Z][a-zA-Z0-9_]*\}/g
const PAD_UNIT = "·"

function accentSegment(segment: string): string {
  let out = ""
  for (const character of segment) out += ACCENTS[character] ?? character
  return out
}

/**
 * Accent the letters, keep the placeholders, pad to the expansion ratio, and
 * bracket the whole thing.
 *
 * The padding is appended INSIDE the brackets so a clipped string loses the
 * padding and the closing bracket first — which is what makes clipping visible
 * rather than merely suspected.
 */
export function pseudolocalizeCodevalancheMessage(value: string): string {
  if (value.length === 0) return "[]"
  let accented = ""
  let lastIndex = 0
  for (const match of value.matchAll(PLACEHOLDER)) {
    const index = match.index ?? 0
    accented += accentSegment(value.slice(lastIndex, index))
    accented += match[0]
    lastIndex = index + match[0].length
  }
  accented += accentSegment(value.slice(lastIndex))
  const padLength = Math.max(1, Math.ceil(value.length * CODEVALANCHE_PSEUDO_EXPANSION_RATIO))
  return `[${accented}${PAD_UNIT.repeat(padLength)}]`
}

/** Characters the expansion adds, as a fraction of the original length. */
export function measureCodevalanchePseudoExpansion(value: string): number {
  if (value.length === 0) return 0
  return (pseudolocalizeCodevalancheMessage(value).length - value.length) / value.length
}
