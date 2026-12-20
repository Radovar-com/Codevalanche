/**
 * Hands-free sends through the same composer the keyboard uses, so it may only
 * replace what is in the box when that is empty or is exactly what voice put
 * there itself. Stage 5: voice remembers its words after they went out, because
 * a run that fails puts those exact words back in the composer; the next
 * utterance replaces them instead of waiting "busy". Text the person typed
 * differs from them and is never overwritten.
 */
export type CodevalancheVoiceModeComposerDraft = { readonly owner: object; readonly body: string }

export function mayCodevalancheVoiceModeReplaceComposer(
  composerBody: string,
  owner: object,
  remembered: CodevalancheVoiceModeComposerDraft | null,
): boolean {
  if (!composerBody.trim()) return true
  return remembered?.owner === owner && remembered.body === composerBody
}
