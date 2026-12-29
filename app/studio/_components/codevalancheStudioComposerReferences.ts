import { revalidateStudioComposerQuoteReferences, type StudioComposerQuoteSource } from "./codevalancheStudioComposerQuoteModel.ts"
import { parseStudioComposerReference } from "./codevalancheStudioComposerReferenceModel.ts"

/** Each reference written in the draft, whether its quote still matches its source, and why the unreadable ones are refused. */
export function readStudioComposerReferences(spellings: readonly string[], sources: readonly StudioComposerQuoteSource[]) {
  const parsed = spellings.map(spelling => ({ spelling, answer: parseStudioComposerReference(spelling) }))
  return {
    entries: parsed.map(({ spelling, answer }) => answer.ok
      ? { spelling, reference: answer.reference, stale: revalidateStudioComposerQuoteReferences([answer.reference], sources).stale.length > 0 }
      : { spelling, reference: null, stale: false }),
    refusals: parsed.flatMap(({ answer }) => answer.ok ? [] : [answer.refusal]),
  }
}
