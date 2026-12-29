import type { ConsentDecision, ConsentRequest } from "../generated/contracts/consent-views.ts"

/** Public types for the native Browser Consent route. */

export type CodevalancheDesktopBrowserConsentKind = "open_website" | "download"

export type CodevalancheDesktopBrowserConsentDecision = ConsentDecision

export type CodevalancheDesktopBrowserConsentRequest = ConsentRequest & {
  readonly kind: CodevalancheDesktopBrowserConsentKind
}

/**
 * #198: why an answer found no question. "expired": its deadline passed;
 * "run_ended": the run that asked was stopped or ended; "not_waiting":
 * answered elsewhere, or dropped. Remembered for the last few settled
 * requests only, so a late click can say which it was.
 */
export type CodevalancheDesktopBrowserConsentLateReason = "expired" | "run_ended" | "not_waiting"
