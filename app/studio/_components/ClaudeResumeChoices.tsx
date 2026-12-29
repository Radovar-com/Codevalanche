"use client"

import { ProgressBar } from "@/components/ui/progress"
import { RadioCards } from "@/components/ui/radio-cards"
import { RadioIndicator } from "@/components/ui/radio-indicator"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import type { ClaudeResumeOffer } from "./claudeResume"

export function ClaudeResumeChoices({offer}: {offer?: ClaudeResumeOffer | null}) {
  if (!offer) return null
  const options = (["summary", "full"] as const).map(value => {
    const summary = value === "summary"
    const caption = t(summary ? "studio.resume.little" : "studio.resume.lot")
    return { value, label: <span className="flex h-full min-w-0 flex-col gap-2 text-platform-caption text-[var(--cv-fg-muted)]">
      <span className="flex items-center gap-2 font-semibold text-[var(--cv-fg)]">
        <RadioIndicator checked={offer.selected === value} />
        {t(summary ? "studio.resume.summary" : "studio.resume.full")}
      </span>
      <span className="flex-1" dir="auto">{t(summary ? "studio.resume.summaryNote" : "studio.resume.fullNote")}</span>
      <span aria-hidden="true">
        <ProgressBar value={offer.reading[value]} label={caption} size="sm" tone={summary ? "success" : "warning"} />
      </span>
      <span>{caption}</span>
    </span> }
  })
  return <div className="@container min-w-0 px-1 py-2" aria-busy={offer.phase === "starting"}>
    <RadioCards className="grid-cols-1 @lg:grid-cols-2 [&>button>span]:h-full" ariaLabel={t("studio.session.recovery.continue")}
      options={options} value={offer.selected} onValueChange={offer.choose} />
    {offer.phase === "failed" && <p role="alert" className="mt-2 text-platform-caption text-[var(--cv-danger)]">{t("studio.resume.failed")}</p>}
  </div>
}
