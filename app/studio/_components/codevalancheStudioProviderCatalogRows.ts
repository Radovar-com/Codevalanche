/**
 * WHICH PROVIDERS ARE NOT ANSWERING, AND WHAT IS BEING SHOWN INSTEAD — Lot 4 /
 * 4B.1, review finding (2026-09-12).
 *
 * Lane L4 built the per-provider catalog resource and the models route has
 * published `providerCatalogs` ever since; no renderer read it. The consequence
 * was not a wrong list but an unexplainable one: a catalog published early
 * BECAUSE one provider was still out looked simply short, and a provider serving
 * a remembered list looked exactly like one serving a current list.
 *
 * This module is the whole mapping, in a plain `.ts` file ON PURPOSE: the picker
 * is a `.tsx` component and the node test runner cannot load JSX, so a mapping
 * that lived there could only ever be asserted through a browser bundle. What it
 * decides — which providers are mentioned, in what words, under whose name — is
 * exactly the part worth pinning directly.
 *
 * A `fresh` provider says NOTHING. A list that works needs no caption, and a row
 * per provider on a healthy machine would be noise the reader learns to skip.
 *
 * `stale` keeps its models on screen and says so. A provider that is briefly
 * unreachable has not stopped having models; blanking its rows would be a
 * different and false statement, and the caption is what keeps the true one
 * honest.
 *
 * Presentation only. What is SELECTABLE remains the resolved selection's and the
 * readiness rules' answer; nothing here grants or withholds anything.
 */

import { codevalancheProviderDisplayLabel } from "../../../lib/ui/codevalancheProviderDisplayLabel.ts"
import type { CodevalancheStudioLocaleKey } from "../../../lib/localization/codevalancheStudioLocaleKeys.ts"

export type CodevalancheProviderCatalogState = {
  readonly providerId: string
  readonly state: "fresh" | "stale" | "loading" | "error"
  readonly error: string | null
  readonly modelCount: number
}

export type CodevalancheProviderCatalogRow = {
  readonly providerId: string
  /** The provider's own name when this build knows one; never a bare id. */
  readonly label: string
  readonly messageKey: CodevalancheStudioLocaleKey
}

const PROVIDER_CATALOG_MESSAGE_KEYS = {
  loading: "studio.core.providerCatalogLoading",
  stale: "studio.core.providerCatalogStale",
  error: "studio.core.providerCatalogUnavailable",
} as const satisfies Record<string, CodevalancheStudioLocaleKey>

export function describeCodevalancheProviderCatalogRows(
  providerCatalogs: readonly CodevalancheProviderCatalogState[] | null | undefined,
): readonly CodevalancheProviderCatalogRow[] {
  if (!providerCatalogs || providerCatalogs.length === 0) return []
  return providerCatalogs.flatMap((entry) => {
    // Optional local endpoints commonly have nothing listening. Their empty
    // catalog is not a composer action; selected-model errors have their own UI.
    if (entry.state === "error" && entry.modelCount === 0
      && (entry.providerId === "lmstudio" || entry.providerId === "openai-compatible-local")) return []
    const messageKey = PROVIDER_CATALOG_MESSAGE_KEYS[
      entry.state as keyof typeof PROVIDER_CATALOG_MESSAGE_KEYS
    ]
    if (!messageKey) return []
    return [{
      providerId: entry.providerId,
      label: codevalancheProviderDisplayLabel(entry.providerId),
      messageKey,
    }]
  })
}
