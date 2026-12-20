/** Public types for the native Browser Consent route. */

export type CodevalancheDesktopBrowserConsentKind = "open_website" | "download"

export type CodevalancheDesktopBrowserConsentDecision =
  | "allow_once"
  | "allow_always"
  | "block_once"
  | "block_always"

export type CodevalancheDesktopBrowserConsentRequest = {
  readonly id: string
  readonly kind: CodevalancheDesktopBrowserConsentKind
  readonly workspaceId: string
  readonly origin: string
  readonly url: string
  /** Suggested filename for a download prompt; empty otherwise. */
  readonly filename: string
  readonly requestedAt: string
  /** When the question stops waiting; null while it waits as long as its run (#198). */
  readonly expiresAt: string | null
  /** The download prompt offers a folder when the user asked to be asked. */
  readonly askWhereToSave: boolean
  readonly defaultDirectory: string
  readonly runKey: string | null
}

/**
 * #198: why an answer found no question. "expired": its deadline passed;
 * "run_ended": the run that asked was stopped or ended; "not_waiting":
 * answered elsewhere, or dropped. Remembered for the last few settled
 * requests only, so a late click can say which it was.
 */
export type CodevalancheDesktopBrowserConsentLateReason = "expired" | "run_ended" | "not_waiting"
