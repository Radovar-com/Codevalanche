import type { CodevalancheStudioLocaleKey } from '../../lib/localization/codevalancheStudioLocaleKeys.ts'

/**
 * #204 (13 Oct 2026): the words of /account, as bundle keys. The page had no
 * translator at all -- "01 / Profile", "Your profile", the raw account status --
 * so a Romanian reader got an English page. Both account pages (the hosted
 * legacy one and the v2 one) read their copy from here, in the reader's language.
 */
// The few shared words ("Sign in", "Try again", "Refresh", "Cancel") come from the core and Settings bundles.
export type AccountCopyKey = CodevalancheStudioLocaleKey | 'common.signIn' | 'common.tryAgain' | 'common.refresh' | 'common.cancel'
export type AccountTranslate = (key: AccountCopyKey, values?: Readonly<Record<string, string | number>>) => string

/** The account service's refusal reasons, each as the sentence a person reads. */
const ACCOUNT_ERROR_KEYS: Readonly<Record<string, AccountCopyKey>> = {
  sign_in_required: 'studio.accountPage.error.signInRequired',
  session_revoked: 'studio.accountPage.error.sessionEnded',
  account_inactive: 'studio.accountPage.error.accountInactive',
  account_service_unconfigured: 'studio.accountPage.error.unavailableHere',
  insights_unconfigured: 'studio.accountPage.error.unavailableHere',
  reauthentication_required: 'studio.accountPage.error.reauthRequired',
  account_service_unavailable: 'studio.accountPage.error.serviceUnavailable',
  backend_not_supported: 'studio.accountPage.error.websiteManaged',
  account_context_changed: 'studio.accountPage.error.accountChanged',
  account_suspended: 'studio.accountPage.error.suspended',
  account_deletion_pending: 'studio.accountPage.error.deletionPending',
  recovery_restricted: 'studio.accountPage.error.recoveryRestricted',
  account_response_invalid: 'studio.accountPage.error.responseInvalid',
  rate_limited: 'studio.accountPage.error.rateLimited',
  account_erasure_worker_not_configured: 'studio.accountPage.error.erasureUnavailable',
  origin_rejected: 'studio.accountPage.error.originRejected',
}

export function accountErrorKey(reason?: string): AccountCopyKey {
  return (reason && Object.hasOwn(ACCOUNT_ERROR_KEYS, reason) ? ACCOUNT_ERROR_KEYS[reason] : undefined)
    ?? 'studio.accountPage.error.generic'
}

/** The account's status as words; a status this page does not know says so instead of printing the code. */
const ACCOUNT_STATUS_KEYS: Readonly<Record<string, AccountCopyKey>> = {
  active: 'studio.accountPage.status.active',
  suspended: 'studio.accountPage.status.suspended',
  deletion_pending: 'studio.accountPage.status.deletionPending',
  deleted: 'studio.accountPage.status.deleted',
}

export function accountStatusKey(status?: string): AccountCopyKey {
  return (status && Object.hasOwn(ACCOUNT_STATUS_KEYS, status) ? ACCOUNT_STATUS_KEYS[status] : undefined)
    ?? 'studio.accountPage.status.unknown'
}

const ACCOUNT_METHOD_KEYS: Readonly<Record<string, AccountCopyKey>> = {
  password: 'studio.accountPage.method.password',
  otp: 'studio.accountPage.method.otp',
  webauthn: 'studio.accountPage.method.webauthn',
  'webauthn-passwordless': 'studio.accountPage.method.passkey',
}

// A social provider is a brand: written as the brand writes it, in every language.
const ACCOUNT_PROVIDER_NAMES: Readonly<Record<string, string>> = { google: 'Google', apple: 'Apple', github: 'GitHub' }

/** A sign-in method's name; a provider this page has no word for keeps its own name. */
export function accountMethodLabel(provider: string, t: AccountTranslate): string {
  if (Object.hasOwn(ACCOUNT_METHOD_KEYS, provider)) return t(ACCOUNT_METHOD_KEYS[provider]!)
  return Object.hasOwn(ACCOUNT_PROVIDER_NAMES, provider) ? ACCOUNT_PROVIDER_NAMES[provider]! : provider
}

/**
 * What the confirmation asks, for the action about to be sent. Disconnecting an
 * application is not "session revocation": it said "This device or app will need
 * to sign in again" and then "The selected session was revoked".
 */
export type AccountConfirmAction = 'revoke_device' | 'revoke_sessions' | 'revoke_other_sessions' | 'revoke_application' | 'request_deletion'

export function accountConfirmKeys(action: AccountConfirmAction): { title: AccountCopyKey; body: AccountCopyKey; notice: AccountCopyKey } {
  switch (action) {
    case 'request_deletion':
      return { title: 'studio.accountPage.confirm.deletionTitle', body: 'studio.accountPage.confirm.deletionBody', notice: 'studio.accountPage.notice.deletionReceived' }
    case 'revoke_sessions':
      return { title: 'studio.accountPage.confirm.signOutTitle', body: 'studio.accountPage.confirm.allBody', notice: 'studio.accountPage.notice.allSignedOut' }
    case 'revoke_other_sessions':
      return { title: 'studio.accountPage.confirm.signOutTitle', body: 'studio.accountPage.confirm.othersBody', notice: 'studio.accountPage.notice.othersSignedOut' }
    case 'revoke_application':
      return { title: 'studio.accountPage.confirm.appTitle', body: 'studio.accountPage.confirm.appBody', notice: 'studio.accountPage.notice.appDisconnected' }
    default:
      return { title: 'studio.accountPage.confirm.signOutTitle', body: 'studio.accountPage.confirm.deviceBody', notice: 'studio.accountPage.notice.sessionSignedOut' }
  }
}

/** Reads the app marker the desktop shell sets: inside the app, the exit goes back to the projects, not to the website. */
export function isInsideCodevalancheApp(): boolean {
  const marker = (globalThis as { codevalancheDesktop?: { enabled?: unknown } }).codevalancheDesktop
  return marker?.enabled === true
}
