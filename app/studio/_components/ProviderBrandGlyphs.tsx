/** Project-drawn letter badges identify providers without embedding vendor artwork. */
import { Plug } from "@/components/ui/icons"
import type { ReactElement, SVGProps } from "react"

import type {
  ExternalAgentMarkId,
  ProviderBrandGradient,
  ProviderBrandId,
} from "../../../lib/ui/provider-brand-identity.ts"

type ProviderBrandGlyphProps = Omit<SVGProps<SVGSVGElement>, "ref" | "children"> & {
  /**
   * The ramp a gradient brand paints with, handed down by `ProviderIcon`.
   *
   * WHY A PROP AND NOT AN IMPORT. This file must have NO runtime dependency —
   * only type edges, which erase. Every component-render harness in
   * `tests/components` stubs the glyph table with an empty resolver, so the day
   * it starts importing a real module at runtime, twenty unrelated suites go
   * red with "Unmocked dependency" and the cost of the change lands on files
   * that never asked for a gradient. `ProviderIcon` already holds the identity
   * module; passing the paint down that existing edge costs nothing.
   */
  readonly brandGradient?: ProviderBrandGradient | null
}

export type ProviderBrandGlyph = (props: ProviderBrandGlyphProps) => ReactElement

/**
 * Shared frame. Callers size the mark with a class; nothing here fixes pixels.
 *
 * `brandGradient` is stripped here rather than in each glyph: it is ours, not
 * SVG's, and spreading it onto the element would put an unknown attribute in
 * the DOM of all eleven marks to serve one.
 */
function glyphFrame(
  { brandGradient: _brandGradient, ...props }: ProviderBrandGlyphProps,
  viewBox: string,
) {
  return {
    xmlns: "http://www.w3.org/2000/svg",
    viewBox,
    fill: "none",
    ...props,
  } as const
}

function badge(label: string, color: string): ProviderBrandGlyph {
  return props => (
    <svg {...glyphFrame(props, "0 0 32 32")}>
      <rect x="1" y="1" width="30" height="30" rx="9" fill={color} />
      <text x="16" y="22" textAnchor="middle" fill="#fff" fontFamily="system-ui, sans-serif" fontWeight="750" fontSize={label.length === 1 ? 18 : 15}>{label}</text>
    </svg>
  )
}

const OpenAiGlyph = badge("OA", "#126959")
const ClaudeGlyph = badge("C", "#a44124")
const GeminiGlyph = badge("GE", "#305aa8")
const GrokGlyph = badge("GR", "#364154")
const DeepSeekGlyph = badge("DS", "#3543a3")
const ZaiGlyph = badge("Z", "#742a6e")
const MoonshotGlyph = badge("M", "#85365d")
const MetaGlyph = badge("ME", "#175582")
const LmStudioGlyph = badge("LM", "#693897")
const AntigravityGlyph = badge("A", "#17667c")
const KimiGlyph = badge("K", "#364a63")
const OpenCodeGlyph = badge("OC", "#405065")
const PiGlyph = badge("P", "#93420e")
export const OpenAiSymbolGlyph = OpenAiGlyph

// ── Codevalanche's own marks for generic endpoints ──────────────────────────

/**
 * A processor die with a spark at its heart: AI running on this machine, the local
 * engine and not the checkpoint it loaded. Codevalanche's own drawing (variant A shown
 * to Maintainer over the plain die, 7 Dec 2026). The die takes the brand colour, the spark the
 * same colour, filled; no gradient ids, so every copy paints even when another is hidden.
 */
const CodevalancheLocalGlyph: ProviderBrandGlyph = props => (
  <svg {...glyphFrame(props, "0 0 24 24")} stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
    <rect x="5" y="5" width="14" height="14" rx="3.5" />
    <path d="M9 2.5v2M15 2.5v2M9 19.5v2M15 19.5v2M2.5 9h2M2.5 15h2M19.5 9h2M19.5 15h2" />
    <path d="M12 8.2l1 2.8 2.8 1-2.8 1-1 2.8-1-2.8-2.8-1 2.8-1z" fill="currentColor" stroke="none" />
  </svg>
)

/** A port on this machine. Never OpenAI's mark — see the identity module. */
const OpenAiCompatibleGlyph: ProviderBrandGlyph = props => <Plug {...glyphFrame(props, "0 0 24 24")} />

/**
 * THE glyph table. `Record<ProviderBrandId, ...>` — a brand with no mark does
 * not compile, which is the whole point of a closed brand vocabulary.
 */
export const PROVIDER_BRAND_GLYPHS: Record<ProviderBrandId, ProviderBrandGlyph> = {
  openai: OpenAiGlyph,
  anthropic: ClaudeGlyph,
  gemini: GeminiGlyph,
  deepseek: DeepSeekGlyph,
  grok: GrokGlyph,
  zai: ZaiGlyph,
  moonshot: MoonshotGlyph,
  meta: MetaGlyph,
  "creator-local": CodevalancheLocalGlyph,
  lmstudio: LmStudioGlyph,
  "openai-compatible": OpenAiCompatibleGlyph,
  "compatible-cloud": OpenAiCompatibleGlyph,
}

/** The marks of dedicated agents (`resolveExternalAgentMark`). */
export const EXTERNAL_AGENT_MARK_GLYPHS: Record<ExternalAgentMarkId, ProviderBrandGlyph> = {
  antigravity: AntigravityGlyph,
  kimi: KimiGlyph,
  opencode: OpenCodeGlyph,
  pi: PiGlyph,
}
