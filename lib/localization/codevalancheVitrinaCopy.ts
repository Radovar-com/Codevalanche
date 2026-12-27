import type { CodevalancheUiLocaleTag } from "./codevalancheLocaleCatalog.ts"

/** The component gallery is a developer page: a language it has no words for reads it in English. */
export function vitrinaCopy<Copy>(
  table: { readonly en: Copy } & Partial<Record<CodevalancheUiLocaleTag, Copy>>,
  locale: CodevalancheUiLocaleTag,
): Copy {
  return table[locale] ?? table.en
}
