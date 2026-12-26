/**
 * ONE VOCABULARY FOR "why the account bridge refused", read by two surfaces.
 *
 * It lived inside `LoginModal`, which is the surface a boot restore CANNOT
 * always reach: the modal renders nothing once the user has chosen Guest
 * (`codevalanche-account-choice`), and a definitive restore failure leaves the
 * app on Guest with no other affordance. W2-BOOT adds a persistent account
 * notice for exactly that case, and it has to name the same reason with the
 * same words — a second table would be a second answer.
 *
 * Pure and host-free: a code in, a localisation key out, and the generic key
 * for anything this build does not recognise.
 */
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys"
export const CODEVALANCHE_ACCOUNT_AUTH_ERROR_MESSAGES: Record<string, CodevalancheStudioLocaleKey> = {
  account_auth_not_ready: "studio.account.error.notReady",
  unauthorized_sender: "studio.account.error.unauthorizedSender",
  idp_misconfigured: "studio.account.error.misconfigured",
  idp_unreachable: "studio.account.error.unreachable",
  timeout: "studio.account.error.timeout",
  idp_declined: "studio.account.error.declined",
  exchange_rejected: "studio.account.error.rejected",
  email_verification_required: "studio.account.error.emailVerificationRequired",
  identity_link_required: "studio.account.error.identityLinkRequired",
  sign_in_method_unavailable: "studio.account.error.methodUnavailable",
  rate_limited: "studio.account.error.rateLimited",
  // A native attempt can fail after Guest was offered, including when its
  // preference could not be saved. Guest remains available for another try.
  account_auth_skip_unavailable: "studio.account.error.skipFailed",
  skip_failed: "studio.account.error.skipFailed",
  skip_unavailable: "studio.account.error.skipUnavailable",
  // THE BOOT RESTORE. `restore_at_boot` re-establishes the stored session
  // without a browser, and until 2026-09-11 a restore that gave up published
  // nothing: the app stayed Guest with no signal, and the focus refresh could
  // not repair it because no session cookie was ever set (owner's main.log,
  // 2026-09-09T07:38:14Z and 10:58:52Z, both `exchange_invalid` after three
  // attempts). The shell now publishes an `error`/`restore` frame carrying
  // these codes, so the welcome screen says which of the two happened.
  // BOX 7: THE CALLBACK REFUSALS THAT USED TO BE ONE OPAQUE CODE. A callback
  // link opened twice, a callback completed after its five minutes, and a
  // cancelled sign-in all arrived as `exchange_rejected` and were reported as
  // "the sign-in attempt was rejected" — including to the person whose sign-in
  // had just SUCCEEDED in another tab. Each now names the step that is missing.
  callback_already_used: "studio.account.error.callbackAlreadyUsed",
  callback_expired: "studio.account.error.callbackExpired",
  sign_in_cancelled: "studio.account.error.signInCancelled",
  // Redemption refusals that travel out of the callback with their own reason.
  account_session_revoked: "studio.account.error.sessionExpired",
  account_status_unavailable: "studio.account.error.unreachable",
  sidecar_unreachable: "studio.account.error.unreachable",
  network_error: "studio.account.error.unreachable",
  idp_unavailable: "studio.account.error.unreachable",
  discovery_unavailable: "studio.account.error.unreachable",
  exchange_invalid: "studio.account.error.rejected",
  // The saved sign-in is over (ended elsewhere, or can no longer be opened on
  // this computer): signing in again is all it takes. "Rejected, try again"
  // described an attempt the person never made.
  invalid_grant: "studio.account.error.sessionExpired",
  corrupted: "studio.account.error.sessionExpired",
  decrypt_failed: "studio.account.error.sessionExpired",
  envelope_binding_mismatch: "studio.account.error.sessionExpired",
  envelope_clock_invalid: "studio.account.error.sessionExpired",
  offline_snapshot_invalid: "studio.account.error.rejected",
  // The account service accepted the sign-in; this computer could not keep it.
  credential_store_unavailable: "studio.account.error.secureStorageUnavailable",
  token_store_read_failed: "studio.account.error.secureStorageUnavailable",
  browser_open_failed: "studio.account.error.browserOpenFailed",
  operation_canceled: "studio.account.error.signInCancelled",
  restore_failed: "studio.account.error.rejected",
}

export function describeCodevalancheAccountAuthError(error: string | null | undefined): CodevalancheStudioLocaleKey {
  return error && CODEVALANCHE_ACCOUNT_AUTH_ERROR_MESSAGES[error]
    ? CODEVALANCHE_ACCOUNT_AUTH_ERROR_MESSAGES[error]
    : "studio.account.error.generic"
}
