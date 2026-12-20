"use client"

/**
 * ProviderIcon — THE provider mark for every Studio surface (design programme 15).
 *
 * Before this component, "which provider is this row?" was answered four times
 * in four vocabularies: the picker printed a source label, the usage rows
 * printed a provider label, the settings cards printed a family label, and the
 * account menu printed nothing. None of them drew a mark, so a list of rows all
 * looked alike and the only way to tell Claude from Codex was to read.
 *
 * The split is deliberate and matches `file-icon-identity` -> changed-files card:
 *
 *   - `lib/ui/provider-brand-identity.ts` decides WHICH brand a driver draws.
 *     Pure, dependency-free, exhaustive over the driver vocabulary.
 *   - `ProviderBrandGlyphs.tsx` decides what that brand LOOKS like. Exhaustive
 *     over the brand vocabulary.
 *   - this file decides how a mark BEHAVES on a surface: tone, fallback,
 *     accessibility, and the one label component every picker shares.
 *
 * ACCESSIBILITY, the rule that decides every `aria` prop here: the icon is
 * decorative BY DEFAULT (`aria-hidden`), because on every surface that adopted
 * it the provider name is already rendered beside it, and a labelled icon would
 * make a screen reader announce "Claude Claude". The single exception is
 * `label`, which a caller passes when the mark stands ALONE — then it becomes
 * an `img` with an accessible name and stops being hidden. There is no way to
 * get both, which is the point: the two states are mutually exclusive and
 * `tests/components/ui-provider-icon-render.test.mts` pins that they stay so.
 */

import type { CSSProperties, ReactNode } from "react"

import type { CodevalancheProviderDriverId } from "../../../lib/ai/providerIdentity.ts"
import {
  PROVIDER_BRANDS,
  providerBrandColorClassName,
  resolveExternalAgentMark,
  providerIconToneClassName,
  resolveProviderBrand,
  resolveProviderBrandGradient,
  type ProviderIconTone,
} from "../../../lib/ui/provider-brand-identity.ts"
import { EXTERNAL_AGENT_MARK_GLYPHS, OpenAiSymbolGlyph, PROVIDER_BRAND_GLYPHS } from "./ProviderBrandGlyphs.tsx"

/** Default mark size. Overridden per surface via `className`. */
export const PROVIDER_ICON_CLASS = "size-[var(--cv-icon)] shrink-0"

export type ProviderIconProps = {
  /**
   * The driver whose brand to draw. `null`/`undefined` is a legitimate state
   * (no connection chosen yet), NOT an error: it renders `fallback`.
   */
  readonly provider: CodevalancheProviderDriverId | null | undefined
  /** A dedicated agent (`dedicated:antigravity`) draws its own mark over the driver's. */
  readonly agentId?: string | null
  /**
   * What to draw when there is no provider. Defaults to nothing — a surface
   * that wants a placeholder box must say so, because silently reserving space
   * for an absent provider is how a row looks permanently half-loaded.
   */
  readonly fallback?: ReactNode
  readonly tone?: ProviderIconTone
  /** Use the standalone vendor symbol in a compact label when available. */
  readonly symbol?: boolean
  readonly className?: string
  readonly style?: CSSProperties
  /**
   * Accessible name. Pass this ONLY when the mark stands alone with no provider
   * text beside it; otherwise the name duplicates what is already announced.
   */
  readonly label?: string
  /** Escape hatch for tests and DOM queries. */
  readonly "data-testid"?: string
}

function joinClassNames(...values: readonly (string | false | null | undefined)[]): string {
  return values.filter((value): value is string => Boolean(value) && value !== "").join(" ")
}

export function ProviderIcon({
  provider,
  agentId,
  fallback = null,
  tone = "default",
  symbol = false,
  className,
  style,
  label,
  "data-testid": dataTestId,
}: ProviderIconProps) {
  const agent = resolveExternalAgentMark(agentId)
  if (agent && "mark" in agent) {
    // The agent's own mark paints in the surface's foreground, like every current-color brand.
    const AgentGlyph = EXTERNAL_AGENT_MARK_GLYPHS[agent.mark]
    const named = typeof label === "string" && label.length > 0
    return (
      <AgentGlyph
        className={joinClassNames(PROVIDER_ICON_CLASS, providerIconToneClassName(null, tone), className)}
        style={style}
        role={named ? "img" : undefined}
        aria-label={named ? label : undefined}
        aria-hidden={named ? undefined : true}
        focusable="false"
        data-agent-mark={agent.mark}
        data-provider-driver={provider ?? undefined}
        data-testid={dataTestId}
      />
    )
  }
  // An agent that is a vendor's own (Grok Build) draws that vendor's brand.
  const brand = agent ? PROVIDER_BRANDS[agent.brand] : resolveProviderBrand(provider)
  if (brand === null) return <>{fallback}</>

  const Glyph = symbol && brand.id === "openai" ? OpenAiSymbolGlyph : PROVIDER_BRAND_GLYPHS[brand.id]
  const accessible = typeof label === "string" && label.length > 0
  // Paint travels down this edge, not through an import in the glyph table:
  // that file stays runtime-dependency-free, which is what keeps every
  // component-render harness in the repo able to stub it with an empty
  // resolver. `null` for the ten brands that paint `currentColor`, and the
  // prop is omitted entirely rather than passed as null so nothing unknown
  // reaches their DOM.
  const brandGradient = resolveProviderBrandGradient(brand.id)

  return (
    <Glyph
      {...(brandGradient ? { brandGradient } : {})}
      className={joinClassNames(
        PROVIDER_ICON_CLASS,
        providerBrandColorClassName(brand.id),
        providerIconToneClassName(brand.id, tone),
        className,
      )}
      style={style}
      // Exactly one of the two states, never both. `img` + name when the mark
      // stands alone; hidden when a label is already rendered beside it.
      role={accessible ? "img" : undefined}
      aria-label={accessible ? label : undefined}
      aria-hidden={accessible ? undefined : true}
      focusable="false"
      data-provider-brand={brand.id}
      data-provider-driver={provider ?? undefined}
      data-testid={dataTestId}
    />
  )
}

export type ProviderOptionLabelProps = {
  readonly provider: CodevalancheProviderDriverId | null | undefined
  readonly agentId?: string | null
  readonly label: ReactNode
  /** Secondary text (plan, account, endpoint). Truncates before the label does. */
  readonly detail?: ReactNode
  readonly tone?: ProviderIconTone
  readonly className?: string
  readonly iconClassName?: string
}

/**
 * THE mark+label pair, shared by the model picker, the settings family cards,
 * the usage rows and the account menu.
 *
 * Sharing it is what stops the four surfaces drifting: the gap, the icon size,
 * the truncation order and the decorative-icon decision are decided once here
 * rather than four times in four files. `min-w-0` on both the row and the label
 * is load-bearing — without it a long endpoint URL pushes the mark out of the
 * row instead of ellipsising, which is the same failure `FILE_ROW_ICON_CLASS`
 * exists to prevent one layer down.
 */
export function ProviderOptionLabel({
  provider,
  agentId,
  label,
  detail,
  tone = "default",
  className,
  iconClassName,
}: ProviderOptionLabelProps) {
  return (
    <span className={joinClassNames("flex min-w-0 items-center gap-2", className)}>
      <ProviderIcon provider={provider} agentId={agentId} tone={tone} className={iconClassName} />
      <span className="min-w-0 truncate">{label}</span>
      {detail ? (
        <span className="min-w-0 shrink truncate text-[var(--ui-fg-muted,currentColor)] opacity-70">
          {detail}
        </span>
      ) : null}
    </span>
  )
}
