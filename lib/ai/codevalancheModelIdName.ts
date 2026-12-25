/**
 * A model id written as a NAME, for the picker's trigger when the catalog has
 * no row (and so no label) for the saved selection (owner, 2026-10-20: the
 * trigger read `claude:claude-sonnet-5`). Every word starts with a capital,
 * short version numbers join with dots: `claude:claude-sonnet-5-5` reads
 * "Claude Sonnet 5.5", `openai:gpt-5-mini` reads "GPT 5 Mini". Display only.
 */
export function formatCodevalancheStudioModelIdAsName(modelId: string): string {
  const bare = modelId.trim().replace(/^[a-z0-9-]+:(?=.)/i, "")
  const words: string[] = []
  for (const token of bare.split(/[-_:\s]+/).filter(Boolean)) {
    const previous = words[words.length - 1]
    if (/^\d{1,2}$/.test(token) && previous !== undefined && /^\d{1,2}(\.\d{1,2})*$/.test(previous)) {
      words[words.length - 1] = `${previous}.${token}`
      continue
    }
    words.push(/^gpt$/i.test(token) ? "GPT" : token.charAt(0).toUpperCase() + token.slice(1))
  }
  return words.length > 0 ? words.join(" ") : modelId
}
