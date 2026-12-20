import { formatCodevalancheCount } from "../../localization/codevalancheDisplayFormat.ts"
import { getCodevalancheTimePresentation } from "../../localization/codevalancheLocalePresentationRef.ts"
import { resolveCodevalancheFormattingLocale } from "../../localization/codevalancheLocaleCatalog.ts"

/**
 * Unit symbols the Local Models pane prints next to numbers. They read the same
 * in every supported locale (GB, and the K / M token shorthand every model card
 * uses), so they live here rather than in the translated Settings bundles. The
 * NUMBER is written in the interface language ("4,5 GB", "12.345"), never in
 * the operating system's: `toFixed` and a bare `toLocaleString()` did that.
 */
export function formatCodevalancheLocalAiGigabytes(bytes: number): string {
  const locale = resolveCodevalancheFormattingLocale(getCodevalancheTimePresentation().locale)
  const amount = new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(bytes / 1e9)
  return `${amount} GB`
}

export function formatCodevalancheLocalAiTokenCount(tokens: number): string {
  if (tokens >= 1048576 && tokens % 1048576 === 0) return `${tokens / 1048576}M`
  if (tokens >= 1024 && tokens % 1024 === 0) return `${tokens / 1024}K`
  return formatCodevalancheCount(tokens)
}
