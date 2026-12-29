/**
 * Provider visual identity (V-71, V-247, V-271; design programme 15 / ProviderIcon).
 *
 * Pure `driver id -> brand identity` mapping. It resolves WHICH brand a
 * provider surface should draw, not what that brand looks like: the identity is
 * a stable `ProviderBrandId` plus the facts a renderer needs to keep the mark
 * legible, and the rendering layer owns the glyph. Same split as
 * `file-icon-identity.ts`, for the same reason — the model picker, the usage
 * rows, the settings family cards and the account menu must agree on "this is
 * Anthropic" without four copies of a provider switch.
 *
 * TWO exhaustiveness gates, both compile-time:
 *
 *   1. `PROVIDER_BRAND_BY_DRIVER_ID` is `Record<CodevalancheProviderDriverId, ...>`,
 *      so registering a driver in `providerIdentity.ts` without giving it a
 *      brand does not compile.
 *   2. the glyph table in `ProviderBrandGlyphs.tsx` is
 *      `Record<ProviderBrandId, ...>`, so adding a brand without drawing it
 *      does not compile.
 *
 * A provider therefore cannot reach a UI surface with no visual identity, which
 * is the whole point: the alternative is a picker row that silently renders
 * nothing and reads as a loading state.
 *
 * Brand identity is NOT the driver's display label. `codevalancheDesktopProviderCatalog`
 * owns the words ("OpenAI Codex", "Claude Code"); this module owns the mark, and
 * several drivers deliberately share one — `openai`/`codex` are one company,
 * `anthropic`/`anthropic-cli` are one company, `zai`/`zai-plan` are one company.
 *
 * Pure and dependency-free (one type-only edge to the driver vocabulary), so it
 * is importable from `node --test`, server components and the desktop shell.
 */

import { isCodevalancheProviderDriverId, type CodevalancheProviderDriverId } from "../ai/providerIdentity.ts"

export const PROVIDER_BRAND_IDS = [
  "openai",
  "anthropic",
  "gemini",
  "deepseek",
  "grok",
  "zai",
  "moonshot",
  "meta",
  "creator-local",
  "lmstudio",
  "openai-compatible",
  "compatible-cloud",
] as const

/** Closed vocabulary of visual identities. One brand may serve several drivers. */
export type ProviderBrandId = (typeof PROVIDER_BRAND_IDS)[number]

/**
 * How a mark survives both themes.
 *
 * `current-color` is the default and the safe one: the glyph paints with
 * `currentColor`, so it inherits whatever foreground the surface already proved
 * readable, in light AND dark, at every tone. Nothing to swap.
 *
 * `brand-color` is the exception, for marks whose recognisability IS the hue
 * (Claude's terracotta). It must declare BOTH themes — a single hex is exactly
 * the bug a dark-mode asset swap exists to paper over, and the pin in
 * `ui-provider-brand-identity.test.mts` refuses the one-value shape.
 *
 * `className` is a hand-written LITERAL and cannot be derived from `light`/`dark`
 * at runtime. Tailwind's JIT only emits an arbitrary-value class it can read as
 * a complete string in source; a template built from the hexes compiles to a
 * class name that matches no rule, so the mark falls back to inherited colour
 * and the whole brand-colour branch quietly does nothing. The pin asserts the
 * literal still contains both declared hexes, so drift between the data and the
 * string is RED rather than invisible.
 */
type ProviderBrandRendering =
  | { readonly mode: "current-color" }
  | {
      readonly mode: "brand-color"
      readonly light: string
      readonly dark: string
      readonly className: string
    }
  | {
      /**
       * For the one brand whose identity is not a colour but a RAMP. Gemini's
       * spark is a blue-to-red gradient in Google's own published asset, and
       * flattening it to a single hex is as wrong as flattening Claude's
       * terracotta to grey.
       *
       * The paint is an SVG gradient rather than a CSS one, because the mark is
       * an `<svg>` path: CSS cannot fill path geometry with a gradient. The
       * `id` is FIXED per brand and deliberately so — the rule this file's
       * glyph table states is that an id may not be UNIQUE PER INSTANCE (there
       * is no `useId` in a server component). A constant id is the opposite
       * case: every instance defines a byte-identical `<linearGradient>`, all
       * references resolve to the first one in document order, and unmounting
       * that instance simply promotes the next identical copy.
       */
      readonly mode: "gradient"
      readonly gradientId: string
      readonly stops: readonly { readonly offset: number; readonly color: string }[]
      /** Where the ramp runs, in the glyph's own 24x24 user space. */
      readonly vector: { readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number }
    }

/** The ramp a gradient brand paints with. Handed to the glyph as a prop. */
export type ProviderBrandGradient = Extract<ProviderBrandRendering, { mode: "gradient" }>

/** Where the mark is drawn. `header`/`muted` step it back so it reads as chrome. */
export const PROVIDER_ICON_TONES = ["default", "header", "muted"] as const
export type ProviderIconTone = (typeof PROVIDER_ICON_TONES)[number]

/** The two themes a mark must stay legible in. Mirrors `ThemeMode`. */
export type ProviderBrandTheme = "light" | "dark"

export type ProviderBrandDefinition = {
  readonly id: ProviderBrandId
  /**
   * The brand's own name, for the accessible name when the icon stands alone.
   * Not the driver's catalog label: two drivers can share this string.
   */
  readonly label: string
  readonly rendering: ProviderBrandRendering
  /**
   * True when the brand identifies a LOCAL ENGINE rather than a hosted model
   * vendor. A local engine running a Qwen checkpoint still shows the engine's
   * mark: the engine is what the user connected, the checkpoint is what it
   * loaded, and conflating the two made "which runtime is this?" unanswerable.
   */
  readonly local: boolean
}

const PROVIDER_BRAND_ID_SET = new Set<string>(PROVIDER_BRAND_IDS)

/**
 * Brand lookup that cannot fall through to `Object.prototype`.
 *
 * Same hazard as the driver lookup below: the brand tables are object literals,
 * so `PROVIDER_BRANDS["toString"]` yields a function rather than `undefined`
 * once the types are erased. Every reader of a brand table goes through here.
 */
function lookupProviderBrand(
  brandId: ProviderBrandId | null | undefined,
): ProviderBrandDefinition | null {
  if (typeof brandId !== "string" || !PROVIDER_BRAND_ID_SET.has(brandId)) return null
  return PROVIDER_BRANDS[brandId] ?? null
}

export const PROVIDER_BRANDS: Record<ProviderBrandId, ProviderBrandDefinition> = {
  openai: {
    id: "openai",
    label: "OpenAI",
    rendering: { mode: "current-color" },
    local: false,
  },
  anthropic: {
    id: "anthropic",
    label: "Claude",
    // The only brand-coloured mark: Claude's terracotta IS the identity, and it
    // clears contrast on both surfaces, so it is kept rather than flattened to
    // foreground. Dark lifts the same hue instead of swapping the asset.
    rendering: {
      mode: "brand-color",
      light: "#D97757",
      dark: "#E88B6C",
      className: "text-[#D97757] dark:text-[#E88B6C]",
    },
    local: false,
  },
  gemini: {
    id: "gemini",
    label: "Gemini",
    // Stops, offsets AND vector are lifted from Google's published mark —
    // `Google Gemini icon 2025.svg`, Wikimedia Commons, retrieved 2026-08-12 —
    // not from a "closest match" palette article: Google publishes no Gemini
    // hexes in a brand guide, so the shipped asset is the primary source there
    // is. The ICON's ramp, not the wordmark's: the wordmark spans its gradient
    // across the whole lockup, so a mark that borrowed it would be flat blue
    // and the rest of the ramp would live under text we do not draw.
    //
    // The vector is the asset's own (18.447,43.42)->(52.153,15.004), scaled
    // from its 65x65 box into this table's 24x24 one — so the sweep crosses at
    // Google's angle — and then stretched 1.45x about its own midpoint. The
    // stretch is the one adapted number here, and it is adapted for a reason:
    // Google's ramp spans roughly half its box because their spark sits inside
    // a padded icon, while this table's spark fills its box edge to edge. Kept
    // literal, the ramp would resolve to flat blue across the whole mark and
    // the lavender end would fall outside the geometry entirely.

    rendering: {
      mode: "gradient",
      gradientId: "codevalanche-brand-gradient-gemini",
      stops: [
        { offset: 0, color: "#4893FC" },
        { offset: 0.27, color: "#4893FC" },
        { offset: 0.777, color: "#969DFF" },
        { offset: 1, color: "#BD99FE" },
      ],
      vector: { x1: 4.01, y1: 18.4, x2: 22.06, y2: 3.17 },
    },
    local: false,
  },
  deepseek: {
    id: "deepseek",
    label: "DeepSeek",
    // #4D6BFE is the vendor's own hex, from the same @lobehub/icons release the
    // whale path was transplanted from. Dark lifts it rather than swapping it.
    rendering: {
      mode: "brand-color",
      light: "#4D6BFE",
      dark: "#7A91FF",
      className: "text-[#4D6BFE] dark:text-[#7A91FF]",
    },
    local: false,
  },
  grok: {
    id: "grok",
    // MONOCHROME BY DECISION OF THE VENDOR, not by omission here. xAI's mark is
    // published as #000 — so `current-color` IS Grok's colour: black on the
    // light surface, white on the dark one, exactly as xAI ships it. Pinning
    // #000 as a "brand colour" would instead paint an invisible mark in dark
    // mode, which is how a brand rule turns into a bug. Same for OpenAI (#000),
    // Moonshot (#16191E) and the Z.ai wordmark.
    label: "Grok",
    rendering: { mode: "current-color" },
    local: false,
  },
  zai: {
    id: "zai",
    label: "Z.ai",
    // Z.ai's own mark is monochrome; #3859FF is Zhipu's — the company that
    // ships Z.ai / GLM — from the same @lobehub/icons source as DeepSeek's.
    // Close to DeepSeek's blue on purpose: that is what the two vendors chose,
    // and the glyphs (a framed Z against a whale) carry the difference.
    rendering: {
      mode: "brand-color",
      light: "#3859FF",
      dark: "#7A90FF",
      className: "text-[#3859FF] dark:text-[#7A90FF]",
    },
    local: false,
  },
  moonshot: {
    id: "moonshot",
    // Moonshot publishes #16191E — a near-black. See the Grok note: a
    // near-black brand keeps `current-color` rather than becoming unreadable
    // on the dark surface.
    label: "Moonshot",
    rendering: { mode: "current-color" },
    local: false,
  },
  meta: {
    id: "meta",
    label: "Meta",
    // Meta publishes #0064E0. It is deliberately NOT adopted here:
    // BRAND-SPEC-20260905 allows ONE accent per surface, and a vendor blue
    // beside the cyan accent is exactly the defect that got the installer
    // preview rejected. `current-color` inherits a foreground the surface
    // has already proven readable in both themes, so this mark adds no
    // unmeasured contrast pair.
    rendering: { mode: "current-color" },
    local: false,
  },
  "creator-local": {
    id: "creator-local",
    label: "Codevalanche Local",
    // The local engine is OURS, so its mark takes Codevalanche's own brand violet —
    // the `--codevalanche-brand-primary` / `--codevalanche-brand-primary-light` pair from
    // globals.css, spelled out here because the JIT cannot read a var().
    rendering: {
      mode: "brand-color",
      light: "#6C5CFF",
      dark: "#8A7DFF",
      className: "text-[#6C5CFF] dark:text-[#8A7DFF]",
    },
    local: true,
  },
  lmstudio: {
    id: "lmstudio",
    label: "LM Studio",
    // #4338CA is LM Studio's published indigo (@lobehub/icons).
    rendering: {
      mode: "brand-color",
      light: "#4338CA",
      dark: "#6E65DF",
      className: "text-[#4338CA] dark:text-[#6E65DF]",
    },
    local: true,
  },
  "openai-compatible": {
    id: "openai-compatible",
    // Deliberately NOT the OpenAI mark. This driver points at whatever is
    // listening on a local port; painting OpenAI's logo on it would claim a
    // vendor relationship the endpoint does not have, and would hide that the
    // traffic never leaves the machine.
    label: "Local endpoint",
    rendering: { mode: "current-color" },
    local: true,
  },
  "compatible-cloud": { id: "compatible-cloud", label: "Compatible cloud API", rendering: { mode: "current-color" }, local: false },
}

/**
 * THE driver -> brand table. Exhaustive by type: a driver added to
 * `CODEVALANCHE_PROVIDER_DRIVER_IDS` without an entry here is a compile error, not a
 * blank icon discovered later in a screenshot.
 */
export const PROVIDER_BRAND_BY_DRIVER_ID: Record<CodevalancheProviderDriverId, ProviderBrandId> = {
  openai: "openai",
  codex: "openai",
  anthropic: "anthropic",
  "anthropic-cli": "anthropic",
  gemini: "gemini",
  deepseek: "deepseek",
  grok: "grok",
  zai: "zai",
  "zai-plan": "zai",
  moonshot: "moonshot",
  meta: "meta",
  // A gateway to many vendors: the neutral hosted glyph, never one vendor's mark.
  openrouter: "compatible-cloud",
  "creator-local": "creator-local",
  lmstudio: "lmstudio",
  "openai-compatible-local": "openai-compatible",
  "openai-compatible-cloud": "compatible-cloud",
  // Hosted external agents reuse the neutral HOSTED connector glyph, without attributing a model
  // vendor. Never the local-endpoint brand: that would announce traffic that leaves the machine as local.
  acp: "compatible-cloud",
  opencode: "compatible-cloud",
  pi: "compatible-cloud",
  muse: "meta",
}

/**
 * The brand a driver draws, or `null` when the caller has no provider yet.
 *
 * The membership check is NOT redundant with the parameter type. Driver ids
 * arrive from persisted rows, IPC payloads and model-id prefixes, all of which
 * are strings at runtime after the types are erased — and
 * `PROVIDER_BRAND_BY_DRIVER_ID` is an object literal, so a plain index lookup
 * inherits `Object.prototype`. Before this guard, `resolveProviderBrandId("toString")`
 * returned the FUNCTION `Object.prototype.toString`, `resolveProviderBrand` then
 * returned `undefined` while declaring `| null`, and `ProviderIcon`'s
 * `brand === null` check missed it — so a surface handed a junk provider string
 * threw `Cannot read properties of undefined (reading 'id')` instead of
 * rendering its fallback. Unknown input denies; it does not crash.
 *
 * `isCodevalancheProviderDriverId` rather than a local `hasOwnProperty` on purpose:
 * the driver vocabulary already has exactly one door, and a second membership
 * test here would be a second vocabulary that could drift from it.
 */
export function resolveProviderBrandId(
  driverId: CodevalancheProviderDriverId | null | undefined,
): ProviderBrandId | null {
  if (!isCodevalancheProviderDriverId(driverId)) return null
  return PROVIDER_BRAND_BY_DRIVER_ID[driverId] ?? null
}

/** The full brand definition for a driver, or `null`. Never throws. */
export function resolveProviderBrand(
  driverId: CodevalancheProviderDriverId | null | undefined,
): ProviderBrandDefinition | null {
  const brandId = resolveProviderBrandId(driverId)
  const brand = lookupProviderBrand(brandId)
  const agentLabel = driverId ? EXTERNAL_AGENT_BRAND_LABELS[driverId] : undefined
  return agentLabel && brand ? { ...brand, label: agentLabel } : brand
}

/** The agents sharing the neutral hosted glyph still name themselves, not "Compatible cloud API". */
const EXTERNAL_AGENT_BRAND_LABELS: Partial<Record<CodevalancheProviderDriverId, string>> = { acp: "ACP", opencode: "OpenCode", pi: "Pi" }

/**
 * Tone classes for the mark's container.
 *
 * `header` and `muted` step the mark back so it reads as chrome beside a label
 * instead of competing with it. A brand-coloured mark keeps its hue at every
 * tone — dimming a brand colour turns a logo into a smudge — and steps back
 * with opacity instead.
 */
export function providerIconToneClassName(
  brandId: ProviderBrandId | null | undefined,
  tone: ProviderIconTone = "default",
): string {
  const brand = lookupProviderBrand(brandId)
  if (brand && brand.rendering.mode !== "current-color") {
    if (tone === "default") return ""
    return tone === "header" ? "opacity-85" : "opacity-70"
  }
  if (tone === "header") return "text-current opacity-85"
  if (tone === "muted") return "text-current opacity-70"
  return "text-current"
}

/**
 * The colour class a mark paints with, or `""` when it inherits.
 *
 * Every glyph paints `fill="currentColor"`, so colour is decided entirely by
 * the text colour on the container. A `current-color` brand sets none and
 * inherits the surface's proven foreground; a `brand-color` brand contributes
 * its JIT-visible literal, which carries the dark variant with it.
 */
export function providerBrandColorClassName(
  brandId: ProviderBrandId | null | undefined,
): string {
  const brand = lookupProviderBrand(brandId)
  if (!brand || brand.rendering.mode !== "brand-color") return ""
  return brand.rendering.className
}

/**
 * The paint a mark resolves to in a theme: a hex for `brand-color`, the
 * gradient reference for `gradient`, `"currentColor"` for everything else.
 */
export function providerBrandFill(
  brandId: ProviderBrandId | null | undefined,
  theme: ProviderBrandTheme,
): string {
  const brand = lookupProviderBrand(brandId)
  if (!brand) return "currentColor"
  if (brand.rendering.mode === "gradient") return `url(#${brand.rendering.gradientId})`
  if (brand.rendering.mode !== "brand-color") return "currentColor"
  return theme === "dark" ? brand.rendering.dark : brand.rendering.light
}

/**
 * The gradient a brand paints with, or `null`.
 *
 * The glyph table calls this to draw its `<defs>`; nothing else should need it.
 * Returning the definition rather than a rendered string keeps the geometry
 * (the ramp's vector) with the data instead of hard-coded in one glyph.
 */
export function resolveProviderBrandGradient(
  brandId: ProviderBrandId | null | undefined,
): ProviderBrandGradient | null {
  const brand = lookupProviderBrand(brandId)
  if (!brand || brand.rendering.mode !== "gradient") return null
  return brand.rendering
}

/** Every driver that draws a given brand. Used by the coherence pins. */
export function listDriverIdsForProviderBrand(
  brandId: ProviderBrandId,
): readonly CodevalancheProviderDriverId[] {
  return (Object.keys(PROVIDER_BRAND_BY_DRIVER_ID) as CodevalancheProviderDriverId[]).filter(
    (driverId) => PROVIDER_BRAND_BY_DRIVER_ID[driverId] === brandId,
  )
}

/**
 * Dedicated agents draw their own published mark (from the ACP registry, the icons
 * Zed shows) instead of the shared hosted-agent glyph. These are icons
 * only: the brand vocabulary above, and its working motions, stay per driver.
 */
const EXTERNAL_AGENT_MARK_IDS = ["antigravity", "kimi", "opencode", "pi"] as const
export type ExternalAgentMarkId = (typeof EXTERNAL_AGENT_MARK_IDS)[number]
const EXTERNAL_AGENT_MARKS: Readonly<Record<string, { readonly mark: ExternalAgentMarkId } | { readonly brand: ProviderBrandId }>> = {
  antigravity: { mark: "antigravity" }, "kimi-code": { mark: "kimi" }, opencode: { mark: "opencode" }, pi: { mark: "pi" },
  "grok-build": { brand: "grok" }, grok: { brand: "grok" }, muse: { brand: "meta" },
}
/** `dedicated:antigravity` (or the bare `antigravity`) -> its mark; `null` for any other agent. */
export function resolveExternalAgentMark(agentId: string | null | undefined): { readonly mark: ExternalAgentMarkId } | { readonly brand: ProviderBrandId } | null {
  if (typeof agentId !== "string") return null
  const id = agentId.startsWith("dedicated:") ? agentId.slice("dedicated:".length) : agentId
  return Object.hasOwn(EXTERNAL_AGENT_MARKS, id) ? EXTERNAL_AGENT_MARKS[id]! : null
}
