"use client"

import type { ReactNode } from "react"
import { SearchSelect } from "@/components/ui/search-select"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { matchesCodevalancheModelSearch } from "./codevalancheStudioModelSearch"

type SearchableModel = {
  readonly value: string
  readonly label: ReactNode
  /** Everything the row can be found by: its name, its source, its id. */
  readonly texts: readonly (string | null | undefined)[]
}

/**
 * A model picked in a form: a plain list that can be searched, as the model
 * picker in the composer is. The rows that are not models ("Same as the
 * Coordinator") stay on top; with nothing typed the chosen model follows them,
 * and the others keep the catalog's order.
 */
export function CodevalancheStudioModelSelect(input: {
  value: string
  first?: readonly SearchableModel[]
  models: readonly SearchableModel[]
  onValueChange: (value: string) => void
  testId?: string
  align?: "start" | "end"
  className?: string
  children: ReactNode
  "aria-label"?: string
  "aria-labelledby"?: string
}) {
  const { t } = useCodevalancheStudioLocalization()
  const { first = [], models, children, value, onValueChange, testId, className } = input
  const chosen = models.filter((model) => model.value === value)
  const ordered = [...first, ...chosen, ...models.filter((model) => model.value !== value)]
  return (
    <SearchSelect
      value={value}
      count={ordered.length}
      find={(query) => ordered.filter((option) => matchesCodevalancheModelSearch(option.texts, query))}
      onValueChange={onValueChange}
      testId={testId}
      align={input.align}
      className={className}
      aria-label={input["aria-label"]}
      aria-labelledby={input["aria-labelledby"]}
      words={{ search: t("studio.core.searchModels"), clear: t("studio.favorites.clearSearch"), nothingFound: t("studio.core.noModelsFound") }}
    >
      {children}
    </SearchSelect>
  )
}
