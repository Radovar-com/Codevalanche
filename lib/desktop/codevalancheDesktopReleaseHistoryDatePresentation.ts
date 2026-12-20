import { getCodevalancheTimePresentation } from "../localization/codevalancheLocalePresentationRef.ts"
import { resolveCodevalancheFormattingLocale } from "../localization/codevalancheLocaleCatalog.ts"
import { resolveCodevalancheSystemTimeZone } from "../localization/codevalancheTimeFormat.ts"

/**
 * Declarative Intl presentation of release-history dates, independent of every
 * release or audit file: the ICU profile publishes it to the shell's native
 * path (Astra 131). It is the body of `datePresentation` in
 * desktopReleaseHistoryBackend.ts, whose source is pinned by its message
 * review; tests/contracts/astra131-icu-subset.test.mts keeps the two equal.
 */
export function codevalancheDesktopReleaseHistoryDatePresentation() {
  const presentation = getCodevalancheTimePresentation()
  const locale = resolveCodevalancheFormattingLocale(presentation.locale)
  let timeZone = presentation.timeZone || resolveCodevalancheSystemTimeZone()
  try { timeZone = new Intl.DateTimeFormat(locale, { timeZone }).resolvedOptions().timeZone } catch { timeZone = resolveCodevalancheSystemTimeZone() }
  const formatter = new Intl.DateTimeFormat(locale, { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })
  const numbers = new Intl.NumberFormat(locale, { useGrouping: false })
  // formatToParts and format can spell ICU literal spaces differently. Start
  // from the exact formatter output, then replace only these fixed probes.
  const months = Array.from({ length: 12 }, (_, month) => formatter.format(new Date(Date.UTC(2006, month, 17))).replace(numbers.format(2006), "{year}").replace(numbers.format(17), "{day}"))
  const digits = Array.from({ length: 10 }, (_, digit) => numbers.format(digit))
  return { months, digits, timeZone }
}
