import { describeCodevalancheProfileProvider, formatCodevalancheProfileDate } from "../../_components/codevalancheProfileSettingsModel.ts"
import type { CodevalancheProfileCoverage } from "../../../../lib/ai-usage/codevalancheProfileApi.ts"
import type { CodevalancheProfileModelUsage } from "../../../../lib/ai-usage/codevalancheProfileStats.ts"
import { translateCodevalancheSettings as settingsT } from "../../../../lib/localization/codevalancheSettingsLocalization.ts"

/**
 * What the Usage & Stats figures cover, in sentences: since when answers are
 * counted, which ones were missed before that, and which agents gave no count.
 */
export function describeCodevalancheProfileCoverage(coverage: CodevalancheProfileCoverage | undefined): readonly string[] {
  if (!coverage) return []
  const { countingSince, earlierUntil } = coverage
  const notes: string[] = []
  if (countingSince === null) {
    notes.push(earlierUntil === null
      ? settingsT("settings.profile.countingNotStarted")
      : settingsT("settings.profile.countingStoppedAfter", { until: formatCodevalancheProfileDate(earlierUntil) }))
  } else if (earlierUntil !== null && earlierUntil < countingSince) {
    notes.push(settingsT("settings.profile.countingResumed", {
      since: formatCodevalancheProfileDate(countingSince),
      until: formatCodevalancheProfileDate(earlierUntil),
    }))
  } else {
    notes.push(settingsT("settings.profile.countingSince", { date: formatCodevalancheProfileDate(countingSince) }))
  }
  if (coverage.unreportedBy.length > 0) {
    notes.push(settingsT("settings.profile.answersWithoutCount", {
      agents: coverage.unreportedBy
        .map(({ driverId, runs }) => `${describeCodevalancheProfileProvider(driverId).label} (${runs})`)
        .join(", "),
    }))
  }
  if (countingSince !== null) notes.push(settingsT("settings.profile.notIncluded"))
  return notes
}

/** Every answer of this model came without a token count: its share is not known. */
export function isCodevalancheProfileModelUncounted(model: CodevalancheProfileModelUsage): boolean {
  return model.runs > 0 && model.unreportedRuns === model.runs
}

/** The model, or its agent when the agent did not say which model answered. */
export function codevalancheProfileModelLabel(model: CodevalancheProfileModelUsage): string {
  return model.modelId === "unknown" ? describeCodevalancheProfileProvider(model.driverId).label : model.modelId.replace(/^(?:creator-local|lmstudio|openai-compatible-local):/, "")
}
