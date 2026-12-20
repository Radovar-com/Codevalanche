/**
 * THE SCALE (owner, 16 Nov 2026: "peste tot, și la modele") owns one family of measures app-wide: space
 * 0/4/8/12/16/24/32, text 12/18 13/20 14/22 16/24 18/26 and the 24/32 display, weights 400/500/600, corners
 * 6/10/14/pill, icons 16 (20 standalone) and controls 24/32/40. Conformance tests that compare class strings or
 * source text with a historical baseline compare them after this normaliser removed the scale-owned utility
 * tokens from BOTH sides, so every other class (colours, layout, states, variants) and every other attribute
 * must still match; each such test pins the scale-owned half separately by number.
 *
 * The token list is closed and precise:
 * - sizes that derive from a control or icon: `h-*`, `min-h-*` and `size-*` with a number, `px`, an arbitrary
 *   length or any arbitrary var()/calc() (a control token such as the old `h-[var(--cv-size-switch-track)]`), and
 *   `w-*` with a number, `px`, an arbitrary length or a scale token only (never `w-full`, `w-auto`, `min-w-0`,
 *   `max-w-*`, a named panel width `w-[var(--cv-size-*)]`, `h-full`, `h-screen`);
 * - spacing: `p*-`, `m*-` (not `*-auto`), `gap-*`, `space-x|y-*`, including negative margins;
 * - every `rounded*`;
 * - text size roles: `text-xs..text-9xl` (with an optional `/line`), `text-platform-*`, `text-[<length>]`
 *   (never a text colour or an alignment);
 * - `leading-*`; weights `font-normal|medium|semibold|bold`;
 * - the scale's arbitrary forms: any utility whose value is `[var(--cv-control-*)]`, `[var(--cv-icon*)]`,
 *   `[var(--cv-space-*)]`, `[var(--cv-radius-*)]` or `[calc(var(--cv-u)*N)]`, and the `[--cv-btn-*:...]`
 *   custom-property utilities;
 * each with any variant prefix (`sm:`, `hover:`, `[&_svg:not([class*='size-'])]:`, `has-[>svg]:`, `data-[x=y]:`)
 * and an optional `!` important marker.
 */

// An arbitrary value is scale-owned only when it names the scale (a control, icon, space or radius token, or a
// multiple of the body unit) or is a plain length; a named panel width such as w-[var(--cv-size-*)] is layout.
const SCALE_VAR = String.raw`\[(?:[^\s\]]*var\(--cv-(?:control|icon|space|radius)[^\s\]]*|calc\(var\(--cv-u\)[^\s\]]*)\]`
const LENGTH = String.raw`(?:\d+(?:\.\d+)?|px|\[-?\d+(?:\.\d+)?(?:px|rem|em)\]|${SCALE_VAR})`
const UTILITY = [
  String.raw`(?:min-h|h|size)-(?:${LENGTH}|\[(?:length:)?(?:var|calc)\([^\s\]]*\)\])`,
  String.raw`w-${LENGTH}`,
  String.raw`-?(?:p|px|py|pt|pr|pb|pl|ps|pe|m|mx|my|mt|mr|mb|ml|ms|me)-${LENGTH}`,
  String.raw`(?:gap|gap-x|gap-y)-${LENGTH}`,
  String.raw`-?space-[xy]-${LENGTH}`,
  String.raw`rounded(?:-(?:t|r|b|l|s|e|tl|tr|br|bl|ss|se|es|ee))?(?:-(?:none|xs|sm|md|lg|xl|2xl|3xl|4xl|full|cv-(?:control|panel|surface|pill)|\[[^\s\]]*\]))?`,
  String.raw`text-(?:xs|sm|base|lg|[2-9]?xl)(?:\/[^\s"'\x60]+)?`,
  String.raw`text-platform-[a-z0-9-]+`,
  String.raw`text-\[(?:\d+(?:\.\d+)?(?:px|rem|em)|length:[^\s\]]+|calc\(var\(--cv-[^\s\]]*\)|var\(--cv-(?:text|font)[^\s\]]*\))\]`,
  String.raw`leading-(?:[a-z0-9.]+|\[[^\s\]]*\])`,
  String.raw`font-(?:normal|medium|semibold|bold)`,
  String.raw`[a-z][a-z-]*-${SCALE_VAR}`,
  String.raw`\[--cv-btn-[a-z-]+:[^\s\]]*\]`,
].join('|')
const PREFIX = String.raw`(?:(?:\[[^\s\]]*(?:\[[^\s\]]*\][^\s\]]*)*\]|[a-z0-9@*-]+(?:-\[[^\s\]]*(?:\[[^\s\]]*\][^\s\]]*)*\])?(?:\/[a-z0-9]+)?):)*`
const TOKEN = String.raw`${PREFIX}!?(?:${UTILITY})!?`

const WHOLE_TOKEN = new RegExp(String.raw`^${TOKEN}$`, 'u')

/** Is this one class token a scale-owned measure? */
export function isScaleOwnedClass(token: string) {
  return WHOLE_TOKEN.test(token)
}

/** A class list (a rendered `class` attribute or a className value) without its scale-owned tokens. */
export function stripScaleOwnedClasses(classList: string) {
  return classList.split(/\s+/u).filter(token => token && !isScaleOwnedClass(token)).join(' ')
}

/** The scale-owned tokens of a class list, in order (what a test pins by number). */
export function scaleOwnedClasses(classList: string) {
  return classList.split(/\s+/u).filter(token => token && isScaleOwnedClass(token))
}

// In source text and markup a class token stands between whitespace and the quotes, backticks or braces of the
// string that holds it. The removed token takes the whitespace before it (or after it at the start of a string),
// so the surrounding text is otherwise untouched.
const IN_TEXT_AFTER_SPACE = new RegExp(String.raw`[ \t]+${TOKEN}(?=[\s"'\x60}]|$)`, 'gu')
const IN_TEXT_AT_START = new RegExp(String.raw`(?<=["'\x60{])${TOKEN}(?:[ \t]+|(?=["'\x60}]))`, 'gu')

/** Source text or HTML markup with every scale-owned class token removed (apply it to both sides of a comparison). */
export function stripScaleOwnedSource(text: string) {
  let previous: string, current = text
  do { previous = current; current = current.replace(IN_TEXT_AFTER_SPACE, '').replace(IN_TEXT_AT_START, '') } while (current !== previous)
  return current
}

/** In HTML markup, only the values of `class` attributes are normalised; every other attribute stays exact. */
export function stripScaleOwnedMarkup(html: string) {
  return html.replace(/\bclass="([^"]*)"/gu, (_match, value: string) => `class="${stripScaleOwnedClasses(value)}"`)
}
