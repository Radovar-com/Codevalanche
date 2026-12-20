import { normalizeConversationSearchNeedle } from "../../../lib/codevalanche/workspace/workspaceConversationSearchText.ts"

const SEPARATORS = /[\s\-_/·,:()]+/u

function searchWords(value: string): string[] {
  return normalizeConversationSearchNeedle(value).split(SEPARATORS).filter(Boolean)
}

/**
 * Model search shared by the composer's model picker and the Favorites menu.
 * Every typed word has to appear somewhere in the model's texts, in any order
 * and across fields: "opus claude", "anthropic sonnet" and "gpt 5" (for
 * "GPT-5.4 Mini") all find their model. Case and diacritics fold as in the
 * sidebar search; a hyphen, slash or space between words is the same gap.
 */
export function matchesCodevalancheModelSearch(texts: readonly (string | null | undefined)[], query: string): boolean {
  const needles = searchWords(query)
  if (!needles.length) return true
  const haystack = searchWords(texts.filter((text): text is string => Boolean(text)).join(" ")).join(" ")
  const joined = haystack.replaceAll(" ", "")
  return needles.every((needle) => haystack.includes(needle) || joined.includes(needle))
}
