/**
 * THE NAME CODEX DECLARES, ON EVERY ROW THAT RUNS IN CODEX (owner, 12 Oct 2026).
 *
 * The OpenAI API key runs its models in the Codex harness, natively
 * (`resolveDefaultCodevalancheHarnessForDriver`), yet its rows were named from
 * a static list: the same GPT-6 Astra read "GPT-6 Astra" there and
 * "GPT-6-Astra", Codex's own name, through the Codex sign-in, in Settings
 * favorites, the composer picker and the phone alike. A row that runs in Codex
 * takes its static-list name from the pinned Codex catalog in
 * codevalancheDesktopCodexModelContract.ts. A model Codex does not name keeps
 * its curated label.
 *
 * The gateway drivers that also run in Codex (Grok, Meta) follow the same rule;
 * Codex's catalog names none of their models today, so they keep their own.
 * Pure and browser-safe.
 */
import { resolveDefaultCodevalancheHarnessForDriver } from "../ai/codevalancheHarnessRegistry.ts"
import { classifyCodevalancheModelSelection } from "../ai/codevalancheProviderContracts.ts"
import { getCodevalancheDesktopCodexModelCapability } from "./codevalancheDesktopCodexModelContract.ts"

/** The model a row that is not Codex's own runs in the Codex harness, or null when it runs elsewhere. */
function readCodexHarnessSlug(modelId: string, harnessId?: string | null): string | null {
  const selection = classifyCodevalancheModelSelection(modelId)
  if (selection.kind !== "qualified" || selection.driverId === "codex") return null
  const harness = harnessId ?? resolveDefaultCodevalancheHarnessForDriver(selection.driverId)
  return harness === "codex" ? selection.modelId : null
}

/** What the pinned Codex catalog calls the model a row runs in Codex, or null when Codex names none. */
export function readCodevalancheCodexHarnessPinnedModelName(modelId: string): string | null {
  const slug = readCodexHarnessSlug(modelId)
  return slug === null ? null : getCodevalancheDesktopCodexModelCapability(slug)?.label ?? null
}
