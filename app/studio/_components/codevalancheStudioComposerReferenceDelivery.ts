/**
 * CAN THIS HARNESS TAKE A CODEVALANCHE-AUTHORED COMPOSER REFERENCE?
 *
 * Today: no harness can, and none claims to.
 *
 * The registry is the authority on what a harness owns, and its declarations
 * are deliberately spelled as refusals rather than omissions — `followUp` reads
 * `delivery: "native_safe_input" | "unsupported"` so that "not proven" looks
 * like a denial instead of a gap somebody might fill in by assumption. There is
 * no equivalent field for composer references, which is the honest answer to
 * "which harness delivers them": none, because none has declared the operation.
 *
 * This module exists so that answer has ONE home. Audit 2026-09-11 #14 found
 * the refusal living as a sentence inside the run lifecycle, fired after the
 * user pressed Send — the draft was accepted, the run route was entered, and
 * only then was the work handed back. The composer now asks the same question
 * before the button is live, and the run route keeps asking it too: a
 * fail-closed rule that guards one of two entrances is a coincidence.
 *
 * When a harness DOES declare the operation, this is where the declaration is
 * read; nothing else needs to change, and references must be delivered rather
 * than dropped.
 */

/**
 * The exact sentence both gates use. English, like every other `setError`
 * string on this path; it moved here verbatim rather than being reworded, so
 * the composer and the run route cannot drift into two explanations of one
 * rule.
 */
export const CODEVALANCHE_STUDIO_COMPOSER_REFERENCE_DELIVERY_REFUSAL =
  "The selected harness does not declare native composer-reference delivery. Attach the files directly instead."

export function harnessDeclaresNativeComposerReferenceDelivery(
  harnessId: string | null | undefined,
): boolean {
  // Not a lookup with an empty table behind it: the registry descriptor carries
  // no composer-reference field at all, so there is nothing to look up. Written
  // as a function anyway because the QUESTION is per harness, and the day one
  // declares the operation this is the single line that changes.
  void harnessId
  return false
}
