"use client"
import { Banner } from "@/components/ui/banner"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"

import { ExternalLink, Gauge } from "@/components/ui/icons"
import { handleCodevalancheStudioExternalLinkClick } from "./codevalancheStudioExternalLinkOpen"

import type { CodevalancheStudioUsageLimitWarningView } from "./containers/codevalancheDesktopUsageLimitWarning.ts"

/**
 * The standing usage-limit card above the composer — the in-product sibling of
 * the CLI providers' own "Approaching weekly usage limit" strip. Presentational
 * only: everything it states (title, reset phrase, link, severity) was derived
 * and freshness-checked in codevalancheDesktopUsageLimitWarning.ts, so this file
 * cannot invent a claim.
 *
 * Deliberately NOT the fused-rail chrome: this is ambient account state, not an
 * operational panel the composer is waiting on, so it reads as a detached card
 * (own rounding, severity-tinted surface) that the banner stack keeps above the
 * goal card and every operational banner. No upgrade button on purpose — the
 * one action besides dismissing is reading the provider's own usage page.
 *
 * NARROW WIDTHS ARE THE DESIGNED CASE, not a fallback. Codevalanche's phone
 * companion mirrors this card at ~390px, and the first version truncated there
 * — losing the reset time, which is the single most actionable fact on the
 * card ("when can I work again?"). Two consequences, both visible below:
 * the headline WRAPS rather than truncating, so the reset always survives; and
 * the usage link collapses to its icon under the `sm` breakpoint, buying back
 * the ~85px that caused the truncation in the first place.
 */
export function CodevalancheStudioUsageLimitBanner({ view, onDismiss }: {
  view: CodevalancheStudioUsageLimitWarningView
  onDismiss: () => void
}) {
  const reached = view.severity === "reached"
  // The headline owns one line; every supporting fact shares the next one.
  //
  // The reset used to ride beside the title, which is fine at 680px and breaks
  // at 390px: the line wraps mid-phrase and leaves a separator dangling at the
  // end of the first line ("… reached ·" / "Resets 14:00"). Facts on their own
  // line wrap as a block, and the reset itself is `nowrap` so a clock reading
  // never splits across lines. No fact is dropped at any width.
  const metaLine = [view.resetText, view.detail].filter((part): part is string => Boolean(part))
  return (
    <Banner
      tone={reached ? "danger" : "warning"}
      role="status"
      aria-label={view.title}
      data-testid="codevalanche-usage-limit-banner"
      data-usage-limit-severity={view.severity}
      icon={<Gauge className="size-[var(--cv-icon)]" />}
      className="items-center px-3 py-2 shadow-sm border-[color-mix(in_srgb,var(--cv-fg)_18%,transparent)]"
      title={<span className="font-medium">{view.title}</span>}
      actionPlacement="end"
      action={view.usagePageUrl ? (
        <a
          href={view.usagePageUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={studioT("studio.core.viewUsage")}
          onClick={(event) => handleCodevalancheStudioExternalLinkClick(event, view.usagePageUrl!)}
          onAuxClick={(event) => handleCodevalancheStudioExternalLinkClick(event, view.usagePageUrl!)}
          className="flex h-[var(--cv-control-sm)] shrink-0 items-center gap-1 text-platform-caption font-medium text-[var(--codevalanche-primary)] hover:underline"
        >
          <span className="hidden sm:inline">{studioT("studio.core.viewUsage")}</span>
          <ExternalLink aria-hidden className="size-[var(--cv-icon)] sm:hidden" />
        </a>
      ) : undefined}
      onDismiss={onDismiss}
      dismissLabel={studioT("studio.core.dismissUsageLimitWarning")}
    >
      {metaLine.length > 0 ? (
        <span className="text-platform-caption">
          {metaLine.map((part, index) => (
            <span key={part} className={index === 0 ? "whitespace-nowrap" : undefined}>
              {index > 0 ? " · " : ""}
              {part}
            </span>
          ))}
        </span>
      ) : null}
    </Banner>
  )
}
