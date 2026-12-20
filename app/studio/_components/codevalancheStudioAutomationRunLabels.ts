import { isCodevalancheAutoModelSentinel } from "../../../lib/ai/codevalancheProviderContracts.ts"
import type { CodevalancheDesktopAutomationRun } from "../../../lib/desktop/codevalancheDesktopAutomationTypes.ts"
import type { CodevalancheStudioLocaleKey } from "../../../lib/localization/codevalancheStudioLocaleKeys.ts"

/**
 * THE WORDS ON ONE ROW OF AUTOMATIONS ▸ VIEW RUNS (Q68, lot D · D2, 25 Sep 2026).
 *
 * The installed 0.2.7820 listed a run as `r1 · codex:gpt-6-astra` beside a raw
 * `manual`: the definition's revision counter, the model's wire id and the
 * trigger's enum value, three machine names on a row a person reads. Each is
 * now said the way the rest of the Studio says it:
 *  - the model by the composer picker's own label ("6 Astra"), Auto as "Auto";
 *  - how the run started ("Started by you", "On schedule", "Catch-up run",
 *    "Retried by you", "Retried automatically");
 *  - the revision only when it is news: a run that used the settings the
 *    automation has now says nothing about them, and one that used an earlier
 *    version says "Earlier settings", with both version numbers in its tooltip
 *    (what "Retry" replays versus what "Run with latest settings" would use).
 *
 * Pure, and free of the React tree and of the picker component: the list
 * injects the picker's label function, so this module can be read by a test
 * without a browser.
 */

export type CodevalancheStudioAutomationRunLabelTranslate = (
  key: CodevalancheStudioLocaleKey,
  values?: Record<string, string | number>,
) => string

/**
 * Which model this attempt ran on, in the composer picker's words.
 *
 * For an Auto automation the captured definition says "auto"; the concrete
 * model is on the row, recorded before the run could spend a token, so the
 * chip shows the intent AND what it resolved to ("Auto → 6-Astra"). A concrete
 * manual selection has nothing to resolve.
 */
export function describeCodevalancheStudioAutomationRunModel(
  run: Pick<CodevalancheDesktopAutomationRun, "definition" | "resolvedModelId">,
  nameModel: (modelId: string) => string,
): string | null {
  const requested = run.definition?.modelId || null
  const resolved = run.resolvedModelId || null
  if (resolved && requested && resolved !== requested) return `${nameModel(requested)} → ${nameModel(resolved)}`
  const only = resolved || requested
  return only ? nameModel(only) : null
}

/**
 * The name a model id is shown under: the Auto sentinel as "Auto", a model the
 * list still offers by its picker label, and a model the list no longer offers
 * by its id, which is then the only name it has (the card rule, Q19).
 */
export function nameCodevalancheStudioAutomationModel(input: {
  readonly modelId: string
  readonly labelFor: (modelId: string) => string | null
  readonly translate: CodevalancheStudioAutomationRunLabelTranslate
}): string {
  if (isCodevalancheAutoModelSentinel(input.modelId)) return input.translate("studio.core.auto")
  return input.labelFor(input.modelId) ?? input.modelId
}

/** How this attempt started, in words. */
export function describeCodevalancheStudioAutomationRunTrigger(
  run: Pick<CodevalancheDesktopAutomationRun, "triggerFired" | "manualRetry">,
  translate: CodevalancheStudioAutomationRunLabelTranslate,
): string {
  switch (run.triggerFired) {
    case "manual":
      return translate("studio.remaining.automation.trigger.manual")
    case "schedule":
      return translate("studio.remaining.automation.trigger.schedule")
    case "catch_up":
      return translate("studio.remaining.automation.trigger.catchUp")
    case "retry":
      return translate(run.manualRetry
        ? "studio.remaining.automation.trigger.retryManual"
        : "studio.remaining.automation.trigger.retryAutomatic")
    default:
      // A trigger this build does not know is still named rather than hidden.
      return String(run.triggerFired)
  }
}

/**
 * "Earlier settings" when this attempt ran an older version of the
 * automation's settings than the automation has now; null when it ran the
 * current ones, or when the row predates revisions.
 */
export function describeCodevalancheStudioAutomationRunRevision(
  run: Pick<CodevalancheDesktopAutomationRun, "definition">,
  currentRevision: number,
  translate: CodevalancheStudioAutomationRunLabelTranslate,
): { readonly label: string; readonly title: string } | null {
  const revision = run.definition?.revision
  if (typeof revision !== "number" || !Number.isFinite(revision)) return null
  if (!Number.isFinite(currentRevision) || revision >= currentRevision) return null
  return {
    label: translate("studio.remaining.automation.run.earlierSettings"),
    title: translate("studio.remaining.automation.run.earlierSettingsTitle", {
      revision,
      current: currentRevision,
    }),
  }
}
