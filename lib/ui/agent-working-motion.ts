import { CodevalancheUiError } from "./uiDomainErrors.ts"

/**
 * How a provider's mark MOVES while the agent is working.
 *
 * The live status row used to draw a grey Lucide spinner: the same anonymous
 * circle whichever vendor was actually burning tokens. It answered "something
 * is happening" and nothing else — not who, not that the run was still alive
 * rather than wedged. This module is the other half of the provider identity
 * split that `provider-brand-identity.ts` starts:
 *
 *   - `provider-brand-identity.ts` decides WHICH brand a driver draws;
 *   - `ProviderBrandGlyphs.tsx` decides what that brand LOOKS like;
 *   - this file decides how that brand MOVES while it is working.
 *
 * Same exhaustiveness gate as the glyph table, for the same reason:
 * `Record<ProviderBrandId, AgentWorkingMotion>` means a brand that reaches the
 * running row without a motion does not compile, rather than showing up as a
 * frozen logo in a screenshot later.
 *
 * WHY THE MOTION IS DATA AND NOT HAND-WRITTEN CSS. The block in `globals.css`
 * is emitted by `buildAgentWorkingMotionCss()` and pinned character-for-character
 * by `tests/components/agent-working-mark.test.mts`; the preview harness and the
 * recorded GIF interpolate the SAME steps. So the animation an owner reviews in
 * a demo and the animation the product ships cannot drift into two different
 * things — there is one table, and everything else is a projection of it.
 *
 * The motions are deliberately DIFFERENT per brand rather than one pulse with
 * eleven colours: at 14px a hue is nearly all the identity a mark has left, and
 * two vendors sharing one motion is how "which model is running?" becomes
 * unanswerable again the moment the row is glanced at rather than read.
 */

import { PROVIDER_BRAND_IDS, type ProviderBrandId } from "./provider-brand-identity.ts"

/** One keyframe. `transform` is emitted verbatim, so it must be a valid value. */
type AgentWorkingMotionStep = {
  /** Percentage along the loop, 0..100. Must start at 0 and end at 100. */
  readonly offset: number
  readonly transform: string
  /** Omitted means "inherit the element's own opacity" — i.e. fully visible. */
  readonly opacity?: number
}

/**
 * The halo is the one thing every brand shares: a soft aura behind the mark.
 *
 * `breathe` is the default — it is what makes a SLOW motion (Moonshot's 5.2s
 * turn) still read as alive between beats. `ping` is for the local endpoint,
 * whose glyph deliberately does not move: a port does not travel, it answers,
 * so the aura pings outward and the mark itself only brightens.
 */
type AgentWorkingHaloKind = "breathe" | "ping"

export type AgentWorkingMotion = {
  /** Keyframe name suffix. Kebab-case, unique across the table. */
  readonly id: string
  /** Human name for the preview harness. Never rendered in the product. */
  readonly title: string
  /** WHY this brand moves this way. Read by the harness; kept here on purpose. */
  readonly rationale: string
  readonly durationMs: number
  readonly easing: string
  readonly halo: AgentWorkingHaloKind
  /** Only set when the motion needs a pivot other than the mark's centre. */
  readonly transformOrigin?: string
  readonly steps: readonly AgentWorkingMotionStep[]
}

/**
 * THE motion table.
 *
 * Two constraints every entry respects, both learned from drawing these at the
 * size they actually ship at (14px in a status row):
 *
 *   1. translations stay under ~2px and scales under ~1.2 — anything larger
 *      stops reading as "this logo is alive" and starts reading as "this logo
 *      is broken and jumping";
 *   2. a rotation that does not return to the start is only allowed where the
 *      glyph's own symmetry closes the loop (OpenAI's blossom every 60°,
 *      Gemini's four-point spark every 90°, Moonshot's full 360°). Everything
 *      else returns to its first frame, so no loop ever snaps.
 */
export const AGENT_WORKING_MOTIONS: Record<ProviderBrandId, AgentWorkingMotion> = {
  "compatible-cloud": {
    id: "relay",
    title: "Relay",
    rationale:
      "A hosted endpoint answers from far away: the glyph lifts toward it and settles back, twice, like a signal going up and the reply coming down. Its own rhythm, so it never reads as the local port's ping.",
    durationMs: 2800,
    easing: "cubic-bezier(0.4, 0, 0.2, 1)",
    halo: "ping",
    steps: [
      { offset: 0, transform: "translateY(0) scale(1)", opacity: 0.6 },
      { offset: 18, transform: "translateY(-0.8px) scale(1.04)", opacity: 1 },
      { offset: 36, transform: "translateY(0) scale(1)", opacity: 0.75 },
      { offset: 54, transform: "translateY(-0.5px) scale(1.02)", opacity: 0.95 },
      { offset: 100, transform: "translateY(0) scale(1)", opacity: 0.6 },
    ],
  },
  anthropic: {
    id: "bloom",
    title: "Bloom",
    // Was 2400ms and read as a still image: at 14px a slow scale is below the
    // threshold where the eye registers motion at all. A working indicator that
    // has to be STARED AT to look alive has failed at its one job.
    rationale:
      "Claude's asterisk beats twice and rests, like the cloud client's own pulse — quick enough to catch in peripheral vision, which is where a status row is actually read.",
    durationMs: 1150,
    easing: "cubic-bezier(0.34, 1.4, 0.5, 1)",
    halo: "breathe",
    steps: [
      { offset: 0, transform: "scale(1) rotate(0deg)", opacity: 0.78 },
      { offset: 26, transform: "scale(1.2) rotate(8deg)", opacity: 1 },
      { offset: 48, transform: "scale(1.02) rotate(2deg)", opacity: 0.9 },
      { offset: 66, transform: "scale(1.11) rotate(5deg)", opacity: 1 },
      { offset: 100, transform: "scale(1) rotate(0deg)", opacity: 0.78 },
    ],
  },
  openai: {
    id: "orbit",
    title: "Orbit",
    // Was 2600ms for 60°, i.e. 23°/s — slower than a clock's second hand, and
    // just as easy to miss.
    rationale:
      "The blossom has six-fold symmetry, so a 60° turn lands exactly on itself — the mark rotates forever without a seam, dipping mid-turn so it breathes as it goes.",
    durationMs: 1300,
    easing: "cubic-bezier(0.55, 0, 0.45, 1)",
    halo: "breathe",
    steps: [
      { offset: 0, transform: "rotate(0deg) scale(1)", opacity: 0.86 },
      { offset: 50, transform: "rotate(30deg) scale(0.9)", opacity: 1 },
      { offset: 100, transform: "rotate(60deg) scale(1)", opacity: 0.86 },
    ],
  },
  gemini: {
    id: "twinkle",
    title: "Twinkle",
    rationale:
      "A four-point spark is a star, and stars twinkle: it shrinks into itself, then overshoots bright on the way out. 90° closes the loop on its own symmetry.",
    durationMs: 2200,
    easing: "cubic-bezier(0.34, 1.56, 0.64, 1)",
    halo: "breathe",
    steps: [
      { offset: 0, transform: "rotate(0deg) scale(1)", opacity: 0.9 },
      { offset: 30, transform: "rotate(38deg) scale(0.8)", opacity: 0.65 },
      { offset: 62, transform: "rotate(66deg) scale(1.18)", opacity: 1 },
      { offset: 100, transform: "rotate(90deg) scale(1)", opacity: 0.9 },
    ],
  },
  deepseek: {
    id: "glide",
    title: "Glide",
    rationale:
      "It is a whale. Whales do not pulse — they cross, banking into the turn, so the mark traces a slow figure-of-eight instead of blinking in place.",
    durationMs: 3000,
    easing: "cubic-bezier(0.45, 0, 0.55, 1)",
    halo: "breathe",
    steps: [
      { offset: 0, transform: "translate(-1px, 0) rotate(-4deg)" },
      { offset: 25, transform: "translate(0, -0.6px) rotate(0deg)" },
      { offset: 50, transform: "translate(1px, 0) rotate(4deg)" },
      { offset: 75, transform: "translate(0, 0.6px) rotate(0deg)" },
      { offset: 100, transform: "translate(-1px, 0) rotate(-4deg)" },
    ],
  },
  grok: {
    id: "dart",
    title: "Dart",
    // The first version faded to opacity 0 at both ends so the return trip was
    // invisible. It solved the loop seam by DELETING the mark twice a second —
    // and a working indicator that blinks out is indistinguishable from one
    // that has crashed. The mark now stays on screen for the whole loop and the
    // spring carries the return instead.
    rationale:
      "Two slashes climbing to the right, so the mark darts up its own diagonal and springs back with a small overshoot. It never leaves the screen — the shuttle is the motion, not a disappearing act.",
    durationMs: 1500,
    easing: "cubic-bezier(0.34, 1.56, 0.64, 1)",
    halo: "breathe",
    steps: [
      { offset: 0, transform: "translate(-0.9px, 0.9px) scale(0.97)", opacity: 0.82 },
      { offset: 42, transform: "translate(1px, -1px) scale(1.08)", opacity: 1 },
      { offset: 60, transform: "translate(0.5px, -0.5px) scale(1.01)", opacity: 0.95 },
      { offset: 74, transform: "translate(0.75px, -0.75px) scale(1.04)", opacity: 1 },
      { offset: 100, transform: "translate(-0.9px, 0.9px) scale(0.97)", opacity: 0.82 },
    ],
  },
  zai: {
    id: "flip",
    title: "Flip",
    rationale:
      "A Z in a frame is a card, so it turns like one: a long rest, then one full flip through its own edge. The rest is why the halo exists — the aura keeps breathing while the card is still.",
    durationMs: 3200,
    easing: "cubic-bezier(0.65, 0, 0.35, 1)",
    halo: "breathe",
    steps: [
      { offset: 0, transform: "perspective(40px) rotateY(0deg) scale(1)" },
      { offset: 55, transform: "perspective(40px) rotateY(0deg) scale(1)" },
      { offset: 78, transform: "perspective(40px) rotateY(180deg) scale(1.06)" },
      { offset: 100, transform: "perspective(40px) rotateY(360deg) scale(1)" },
    ],
  },
  moonshot: {
    id: "moonrise",
    title: "Moonrise",
    rationale:
      "A crescent turning through a full phase, linear and unhurried. It is the slowest motion in the table on purpose: not every provider should feel frantic.",
    durationMs: 5200,
    easing: "linear",
    halo: "breathe",
    steps: [
      { offset: 0, transform: "rotate(0deg) scale(1)", opacity: 0.85 },
      { offset: 50, transform: "rotate(180deg) scale(1.08)", opacity: 1 },
      { offset: 100, transform: "rotate(360deg) scale(1)", opacity: 0.85 },
    ],
  },
  meta: {
    id: "loop",
    title: "Loop",
    rationale:
      "The ribbon has two-fold symmetry, so a HALF turn lands exactly on itself — the mark travels forever without a seam, which is the second clause of the rule above rather than an exception to it. Slow and even, because a looped ribbon that hurries reads as a spinner.",
    durationMs: 2600,
    easing: "cubic-bezier(0.5, 0, 0.5, 1)",
    halo: "breathe",
    steps: [
      { offset: 0, transform: "rotate(0deg) scale(1)", opacity: 0.8 },
      { offset: 50, transform: "rotate(90deg) scale(1.06)", opacity: 1 },
      { offset: 100, transform: "rotate(180deg) scale(1)", opacity: 0.8 },
    ],
  },
  "creator-local": {
    id: "tick",
    title: "Tick",
    rationale:
      "The local engine is a processor die, and a die does not breathe — it clocks. Two hard beats and a long rest, snapped rather than eased, so it reads mechanical next to the organic ones.",
    durationMs: 1500,
    easing: "cubic-bezier(0.2, 0, 0, 1)",
    halo: "breathe",
    steps: [
      { offset: 0, transform: "scale(1)", opacity: 0.7 },
      { offset: 8, transform: "scale(1.14)", opacity: 1 },
      { offset: 20, transform: "scale(1)", opacity: 0.86 },
      { offset: 30, transform: "scale(1.08)", opacity: 1 },
      { offset: 42, transform: "scale(1)", opacity: 0.8 },
      { offset: 100, transform: "scale(1)", opacity: 0.7 },
    ],
  },
  lmstudio: {
    id: "levels",
    title: "Levels",
    rationale:
      "The glyph is already a panel of bars, so it moves like the meter it draws: squashed, overshooting, settling. The pivot sits on the baseline, because meters grow from the floor.",
    durationMs: 1400,
    easing: "cubic-bezier(0.36, 0.07, 0.19, 0.97)",
    halo: "breathe",
    transformOrigin: "center bottom",
    steps: [
      { offset: 0, transform: "scaleY(1) translateY(0)" },
      { offset: 25, transform: "scaleY(0.8) translateY(0.5px)" },
      { offset: 55, transform: "scaleY(1.12) translateY(-0.7px)" },
      { offset: 78, transform: "scaleY(0.94) translateY(0.2px)" },
      { offset: 100, transform: "scaleY(1) translateY(0)" },
    ],
  },
  "openai-compatible": {
    id: "ping",
    title: "Ping",
    rationale:
      "Whatever is listening on that port did not move — it answered. So the glyph holds still and only brightens, and the aura is what travels: a radar ping leaving the socket.",
    durationMs: 2400,
    easing: "cubic-bezier(0.4, 0, 0.2, 1)",
    halo: "ping",
    steps: [
      { offset: 0, transform: "scale(1)", opacity: 0.55 },
      { offset: 12, transform: "scale(1.06)", opacity: 1 },
      { offset: 40, transform: "scale(1)", opacity: 0.8 },
      { offset: 100, transform: "scale(1)", opacity: 0.55 },
    ],
  },
}

/**
 * The two aura motions, as data for the same reason the glyph motions are: the
 * preview harness and the GIF draw the halo too, and a halo they invent is a
 * halo the product does not have.
 */
const AGENT_WORKING_HALO_MOTIONS: Record<
  AgentWorkingHaloKind,
  { readonly keyframeName: string; readonly easing: string; readonly steps: readonly AgentWorkingMotionStep[] }
> = {
  breathe: {
    keyframeName: "codevalanche-agent-mark-halo",
    easing: "cubic-bezier(0.4, 0, 0.2, 1)",
    steps: [
      { offset: 0, transform: "scale(0.7)", opacity: 0.08 },
      { offset: 45, transform: "scale(1.12)", opacity: 0.3 },
      { offset: 100, transform: "scale(0.7)", opacity: 0.08 },
    ],
  },
  ping: {
    keyframeName: "codevalanche-agent-mark-halo-ping",
    easing: "cubic-bezier(0.2, 0.6, 0.3, 1)",
    steps: [
      { offset: 0, transform: "scale(0.4)", opacity: 0.45 },
      { offset: 70, transform: "scale(1.7)", opacity: 0 },
      { offset: 100, transform: "scale(1.7)", opacity: 0 },
    ],
  },
}

/** The attribute the CSS keys on. One name, so a typo cannot half-work. */
const AGENT_WORKING_MARK_ATTRIBUTE = "data-codevalanche-agent-mark"
export const AGENT_WORKING_MARK_CLASS = "codevalanche-agent-mark"
export const AGENT_WORKING_MARK_GLYPH_CLASS = "codevalanche-agent-mark__glyph"
export const AGENT_WORKING_MARK_HALO_CLASS = "codevalanche-agent-mark__halo"

/** Markers the generated block sits between inside `app/globals.css`. */
export const AGENT_WORKING_MOTION_CSS_BEGIN = "/* AGENT-WORKING-MOTION:BEGIN (generated by lib/ui/agent-working-motion.ts) */"
export const AGENT_WORKING_MOTION_CSS_END = "/* AGENT-WORKING-MOTION:END */"
export const AGENT_WORKING_MOTION_COMPANION_CSS_BEGIN = "/* AGENT-WORKING-MOTION-COMPANION:BEGIN (generated by lib/ui/agent-working-motion.ts) */"
export const AGENT_WORKING_MOTION_COMPANION_CSS_END = "/* AGENT-WORKING-MOTION-COMPANION:END */"

/**
 * Brands whose motion ships in `app/agent-working-motion-companion.css`, loaded
 * by the root layout right after `app/globals.css`, instead of in the globals
 * block. `app/globals.css` is a pinned stylesheet — the Connections legacy
 * screenshot suite renders its baseline against it byte for byte — so a brand
 * that arrives after that baseline brings its own stylesheet rather than
 * editing the pinned one. Same generator, same pins, one more file.
 */
export const AGENT_WORKING_MOTION_COMPANION_BRAND_IDS: readonly ProviderBrandId[] = ["compatible-cloud"]

function keyframeName(motionId: string): string {
  return `codevalanche-agent-mark-${motionId}`
}

function renderSteps(steps: readonly AgentWorkingMotionStep[]): string {
  return steps
    .map((step) => {
      const declarations = [`transform: ${step.transform};`]
      if (step.opacity !== undefined) declarations.push(`opacity: ${step.opacity};`)
      return `  ${step.offset}% { ${declarations.join(" ")} }`
    })
    .join("\n")
}

function brandSelector(brandId: ProviderBrandId): string {
  return `[${AGENT_WORKING_MARK_ATTRIBUTE}="${brandId}"]`
}

function renderBrandMotionCss(brandId: ProviderBrandId): string {
  const motion = AGENT_WORKING_MOTIONS[brandId]
  const selector = brandSelector(brandId)
  const origin = motion.transformOrigin
    ? `\n  transform-origin: ${motion.transformOrigin};`
    : ""
  const halo = AGENT_WORKING_HALO_MOTIONS[motion.halo]
  const haloOverride = motion.halo === "breathe"
    ? ""
    : `\n${selector} .${AGENT_WORKING_MARK_HALO_CLASS} {
  animation-name: ${halo.keyframeName};
  animation-timing-function: ${halo.easing};
}`
  return `/* ${motion.title} — ${motion.rationale} */
@keyframes ${keyframeName(motion.id)} {
${renderSteps(motion.steps)}
}
${selector} {
  --codevalanche-agent-mark-period: ${motion.durationMs}ms;
}
${selector} .${AGENT_WORKING_MARK_GLYPH_CLASS} {
  animation: ${keyframeName(motion.id)} ${motion.durationMs}ms ${motion.easing} infinite;
  animation-play-state: var(--codevalanche-animation-play-state, running);${origin}
}${haloOverride}`
}

/**
 * The exact CSS that must live in `app/globals.css` (every brand outside
 * `AGENT_WORKING_MOTION_COMPANION_BRAND_IDS`).
 *
 * Plain class and attribute selectors rather than Tailwind utilities, and that
 * is not a style preference: Tailwind's JIT only emits a class it can read as a
 * complete literal in source, so a utility assembled per brand at runtime
 * compiles to a rule that does not exist — the same trap
 * `provider-brand-identity.ts` documents for the brand colour literal, one
 * layer down.
 */
export function buildAgentWorkingMotionCss(): string {
  const blocks: string[] = []

  blocks.push(`${AGENT_WORKING_MOTION_CSS_BEGIN}
/* The working indicator's motion, one signature per provider brand.

   GENERATED from AGENT_WORKING_MOTIONS in lib/ui/agent-working-motion.ts and
   pinned character-for-character by tests/components/agent-working-mark.test.mts.
   Edit the table, not this block — a hand edit here goes RED, on purpose: the
   preview harness and the recorded GIF interpolate the same steps, so the demo
   an owner approves and the animation the product ships stay the same thing. */

.${AGENT_WORKING_MARK_CLASS} {
  position: relative;
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  line-height: 0;
}

/* The aura. It is what keeps a SLOW mark (Moonshot turns once per 5.2s, Z.ai
   rests for half its loop) reading as alive between beats — without it, a run
   that is thinking hard looks like a run that has hung. It inherits the mark's
   colour, so a brand-coloured glyph gets a brand-coloured glow for free. */
.${AGENT_WORKING_MARK_HALO_CLASS} {
  position: absolute;
  inset: -55%;
  border-radius: 9999px;
  pointer-events: none;
  opacity: 0;
  background: radial-gradient(
    circle,
    color-mix(in srgb, currentColor 55%, transparent) 0%,
    color-mix(in srgb, currentColor 18%, transparent) 45%,
    transparent 72%
  );
  animation: ${AGENT_WORKING_HALO_MOTIONS.breathe.keyframeName} var(--codevalanche-agent-mark-period, 2400ms)
    ${AGENT_WORKING_HALO_MOTIONS.breathe.easing} infinite;
  animation-play-state: var(--codevalanche-animation-play-state, running);
}

.${AGENT_WORKING_MARK_GLYPH_CLASS} {
  display: block;
  transform-origin: center;
  will-change: transform, opacity;
}

@keyframes ${AGENT_WORKING_HALO_MOTIONS.breathe.keyframeName} {
${renderSteps(AGENT_WORKING_HALO_MOTIONS.breathe.steps)}
}

@keyframes ${AGENT_WORKING_HALO_MOTIONS.ping.keyframeName} {
${renderSteps(AGENT_WORKING_HALO_MOTIONS.ping.steps)}
}`)

  for (const brandId of PROVIDER_BRAND_IDS) {
    if (!AGENT_WORKING_MOTION_COMPANION_BRAND_IDS.includes(brandId)) blocks.push(renderBrandMotionCss(brandId))
  }

  blocks.push(`/* Motion is the enhancement, never the message — the same rule the effort
   comet follows above. With reduced motion the mark keeps its brand, its
   colour and its position, and liveness is carried by the elapsed-time counter
   beside it, which ticks whether or not anything moves. The halo is dropped
   rather than frozen: a static glow is a decoration nobody asked for. */
@media (prefers-reduced-motion: reduce) {
  .${AGENT_WORKING_MARK_GLYPH_CLASS} {
    animation: none;
    transform: none;
    opacity: 1;
  }
  .${AGENT_WORKING_MARK_HALO_CLASS} {
    animation: none;
    opacity: 0;
  }
}
${AGENT_WORKING_MOTION_CSS_END}`)

  return blocks.join("\n\n")
}

/**
 * The exact CSS that must live in `app/agent-working-motion-companion.css`: the
 * companion brands' motions, with a reduced-motion guard scoped to those same
 * brand selectors so it outranks their animation rules.
 */
export function buildAgentWorkingMotionCompanionCss(): string {
  const selectors = AGENT_WORKING_MOTION_COMPANION_BRAND_IDS.map(brandSelector)
  return [`${AGENT_WORKING_MOTION_COMPANION_CSS_BEGIN}
/* GENERATED from AGENT_WORKING_MOTIONS in lib/ui/agent-working-motion.ts and
   pinned character-for-character by tests/components/agent-working-mark.test.mts.
   The shared mark, halo and glyph rules live in the AGENT-WORKING-MOTION block
   of app/globals.css; this file adds only the companion brands. */`,
  ...AGENT_WORKING_MOTION_COMPANION_BRAND_IDS.map(renderBrandMotionCss),
  `@media (prefers-reduced-motion: reduce) {
  ${selectors.map(selector => `${selector} .${AGENT_WORKING_MARK_GLYPH_CLASS}`).join(",\n  ")} {
    animation: none;
    transform: none;
    opacity: 1;
  }
  ${selectors.map(selector => `${selector} .${AGENT_WORKING_MARK_HALO_CLASS}`).join(",\n  ")} {
    animation: none;
    opacity: 0;
  }
}
${AGENT_WORKING_MOTION_COMPANION_CSS_END}`].join("\n\n")
}

/**
 * The motion a brand moves with. Never throws, never falls through to
 * `Object.prototype` — same hazard, same guard as the brand lookup: these ids
 * arrive as plain strings once the types are erased.
 */
export function resolveAgentWorkingMotion(
  brandId: ProviderBrandId | null | undefined,
): AgentWorkingMotion | null {
  if (typeof brandId !== "string") return null
  if (!PROVIDER_BRAND_IDS.includes(brandId as ProviderBrandId)) return null
  return AGENT_WORKING_MOTIONS[brandId as ProviderBrandId] ?? null
}

/** One `name(a, b)` term of a transform list, with its units kept. */
export type AgentWorkingTransformTerm = {
  readonly name: string
  readonly args: readonly { readonly value: number; readonly unit: string }[]
}

const TRANSFORM_TERM_PATTERN = /([a-zA-Z]+)\(([^)]*)\)/g
const NUMBER_WITH_UNIT_PATTERN = /^(-?[\d.]+)([a-z%]*)$/

/** `"scale(1.16) rotate(6deg)"` -> two terms. Order is preserved and load-bearing. */
export function parseAgentWorkingTransform(value: string): AgentWorkingTransformTerm[] {
  const terms: AgentWorkingTransformTerm[] = []
  for (const match of value.matchAll(TRANSFORM_TERM_PATTERN)) {
    const args = match[2]
      .split(",")
      .map((raw) => raw.trim())
      .filter((raw) => raw.length > 0)
      .map((raw) => {
        const parsed = NUMBER_WITH_UNIT_PATTERN.exec(raw)
        if (!parsed) throw new CodevalancheUiError("agent_working_transform_unparsable", `Unparsable transform argument: ${raw}`)
        return { value: Number(parsed[1]), unit: parsed[2] }
      })
    terms.push({ name: match[1], args })
  }
  return terms
}

/** The function sequence of a transform, e.g. `"scale/rotate"`. */
export function agentWorkingTransformSignature(value: string): string {
  return parseAgentWorkingTransform(value)
    .map((term) => `${term.name}:${term.args.length}`)
    .join("/")
}

/**
 * A CSS timing function as a callable curve.
 *
 * The GIF recorder needs this because CSS does not just interpolate BETWEEN
 * keyframes — it eases between them, and an unEASED sample is a different
 * animation from the one that ships. Newton-Raphson with a bisection fallback,
 * which is what browsers do; four iterations is well past pixel-accurate at
 * this size.
 */
export function agentWorkingEasing(easing: string): (t: number) => number {
  if (easing === "linear") return (t) => t
  const match = /cubic-bezier\(([^)]+)\)/.exec(easing)
  if (!match) return (t) => t
  const [x1, y1, x2, y2] = match[1].split(",").map((raw) => Number(raw.trim()))
  const curveX = (t: number) => bezier(t, x1, x2)
  const curveY = (t: number) => bezier(t, y1, y2)
  return (target) => {
    let guess = target
    for (let iteration = 0; iteration < 6; iteration += 1) {
      const error = curveX(guess) - target
      if (Math.abs(error) < 1e-5) break
      const slope = bezierSlope(guess, x1, x2)
      if (Math.abs(slope) < 1e-6) break
      guess -= error / slope
    }
    return curveY(Math.min(1, Math.max(0, guess)))
  }
}

function bezier(t: number, p1: number, p2: number): number {
  const inverse = 1 - t
  return 3 * inverse * inverse * t * p1 + 3 * inverse * t * t * p2 + t * t * t
}

function bezierSlope(t: number, p1: number, p2: number): number {
  const inverse = 1 - t
  return 3 * inverse * inverse * p1 + 6 * inverse * t * (p2 - p1) + 3 * t * t * (1 - p2)
}

/**
 * The transform/opacity a motion is at, `progress` fractions into its loop.
 *
 * The product does not call this — the browser interpolates for it. The preview
 * harness and the recorded GIF do, which is the whole point: they sample the
 * SHIPPED table, eased with the SHIPPED timing function, instead of re-drawing
 * an approximation of it. A demo that shows a motion the product does not have
 * is exactly the kind of evidence this codebase refuses to accept.
 *
 * Interpolation is term-by-term and requires both keyframes to use the same
 * function sequence; `tests/components/agent-working-mark.test.mts` pins that
 * every consecutive pair in the table does, so this never silently degrades to
 * a snap.
 */
export function sampleAgentWorkingMotion(
  motion: AgentWorkingMotion,
  progress: number,
): { transform: string; opacity: number } {
  const steps = motion.steps
  const clamped = Math.min(1, Math.max(0, progress)) * 100
  let previous = steps[0]
  let next = steps[steps.length - 1]
  for (let index = 0; index < steps.length - 1; index += 1) {
    if (clamped >= steps[index].offset && clamped <= steps[index + 1].offset) {
      previous = steps[index]
      next = steps[index + 1]
      break
    }
  }
  const span = next.offset - previous.offset
  const linear = span <= 0 ? 0 : (clamped - previous.offset) / span
  const eased = agentWorkingEasing(motion.easing)(linear)

  const fromTerms = parseAgentWorkingTransform(previous.transform)
  const toTerms = parseAgentWorkingTransform(next.transform)
  const sameShape =
    fromTerms.length === toTerms.length &&
    fromTerms.every((term, index) =>
      term.name === toTerms[index].name && term.args.length === toTerms[index].args.length,
    )

  const transform = sameShape
    ? fromTerms
        .map((term, termIndex) => {
          const args = term.args.map((arg, argIndex) => {
            const target = toTerms[termIndex].args[argIndex]
            const value = interpolate(arg.value, target.value, eased)
            return `${Number(value.toFixed(4))}${arg.unit}`
          })
          return `${term.name}(${args.join(", ")})`
        })
        .join(" ")
    : eased < 0.5
      ? previous.transform
      : next.transform

  return {
    transform,
    opacity: interpolate(previous.opacity ?? 1, next.opacity ?? 1, eased),
  }
}

function interpolate(from: number, to: number, ratio: number): number {
  return from + (to - from) * ratio
}
