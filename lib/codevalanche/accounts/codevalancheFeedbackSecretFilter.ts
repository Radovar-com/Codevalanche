import { redactCodevalancheDiagnosticTextStrict } from 'creator-desktop/diagnostics'

/**
 * Feedback text is free-form and people paste errors into it, keys included.
 * It goes through the same strict filter as every diagnostic byte (provider
 * keys such as sk-, ghp_, github_pat_, AIza and xox?-, bearer headers, JWTs,
 * private keys, secret assignments, e-mail addresses and home paths) before it
 * leaves the device, and again on the server for clients that predate this.
 * When the audit still objects, the whole text is withheld rather than sent.
 *
 * The filter can lengthen text (a short key becomes a longer placeholder), so
 * the result is clipped to the caller's ceiling; a clipped placeholder never
 * reveals the value it replaced.
 */
export function filterCodevalancheFeedbackText(text: string, maxLength: number): string {
  const filtered = redactCodevalancheDiagnosticTextStrict(text.trim()).trim()
  return filtered.length > maxLength ? filtered.slice(0, maxLength) : filtered
}
