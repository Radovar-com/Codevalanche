import type { CodevalancheConversationSearchResult } from "./codevalancheStudioConversationData"

export function CodevalancheConversationSearchSnippet({
  result,
}: {
  result: Pick<CodevalancheConversationSearchResult, "snippet" | "snippetMatchStart" | "snippetMatchLength">
}) {
  // A match on the title itself has nothing to quote: the row already shows the title.
  if (result.snippet === "Conversation title match") return null
  const start = result.snippetMatchStart ?? 0
  const length = result.snippetMatchLength ?? 0
  if (length <= 0 || start < 0 || start + length > result.snippet.length) return <>{result.snippet}</>
  return (
    <>
      {result.snippet.slice(0, start)}
      <mark className="bg-[var(--cv-surface-hover)] font-semibold text-[var(--codevalanche-neutral-900)]">
        {result.snippet.slice(start, start + length)}
      </mark>
      {result.snippet.slice(start + length)}
    </>
  )
}
