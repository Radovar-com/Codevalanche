/**
 * W7-CONT-LOCAL (wave 7, stage 3): is this failed run the CLOUD PROVIDER being
 * down -- an outage, a 5xx, an overloaded service, the network gone -- rather
 * than something the person or their account has to fix?
 *
 * Only an outage earns the "Continue locally?" offer. Deliberately NOT an
 * outage, and checked first so a mixed report never reads as one:
 * - the person's own stop or a cancellation (they chose it);
 * - sign-in, keys, permissions (401/403): a local model does not fix an account;
 * - rate and usage limits, credit (429, quota): the account's state, with its
 *   own notice and its own pause (`formatDesktopAgentSubscriptionQuotaPause`);
 * - a conversation that no longer fits the window: the local window is smaller.
 *
 * Reads the run's recorded failure code and the words its harness reported,
 * as they are; nothing here rewrites them. Pure: no I/O, no localization (this
 * module may sit beside the prompt path).
 */

export type CodevalancheCloudProviderOutageInput = Readonly<{
  /** The run's recorded failure code (`projection.failedReason`), when any. */
  failedReason?: string | null
  /** The harness's own report or the run's summary, when any. */
  message?: string | null
}>

const NOT_AN_OUTAGE: readonly RegExp[] = [
  // The person's own stop / a cancellation.
  /(?:^|[^a-z])(?:cancell?ed|aborted|abort_error|aborterror|user_stopped|stopped_by_user|interrupted_by_user)(?:[^a-z]|$)/iu,
  /\buser (?:cancell?ed|stopped|aborted)\b/iu,
  // Sign-in, keys, permissions.
  /\b40[13]\b/u,
  /(?:^|_|\b)(?:unauthori[sz]ed|unauthenticated|forbidden|not_signed_in|signed_out|sign_in_required|login_required|not_logged_in|authentication(?:_required|_error|_failed)?|auth_required|invalid_api_key|invalid[ _]x-api-key|api[ _]key|permission_denied|credential)(?:_|\b|$)/iu,
  /\b(?:please (?:run )?\/?login|sign in again|log in again)\b/iu,
  // Rate and usage limits, credit.
  /\b429\b/u,
  /(?:^|_|\b)(?:rate[ _-]?limit(?:ed|_error)?|too[ _]many[ _]requests|quota|usage[ _]limit|insufficient_quota|limit_reached|credit|billing|no_credit)(?:_|\b|$)/iu,
  // The conversation, not the provider.
  /(?:^|_|\b)(?:context[ _]window|context_length|prompt is too long|maximum context)(?:_|\b|$)/iu,
]

const OUTAGE_CODE = /(?:^|_)(?:(?:provider|service|endpoint|gateway|server|upstream|api)_(?:unavailable|unreachable|not_ready|error|down)|overloaded(?:_error)?|internal_server_error|bad_gateway|gateway_timeout|server_error|api_error|network_error|connection_error|stream_disconnected)(?:_|$)/u

const OUTAGE_WORDS: readonly RegExp[] = [
  // HTTP 5xx in a status position ("status 503", "API Error: 500", "HTTP 502", "529 overloaded").
  /\b(?:status(?: code)?|http|api error|error|code)\s*[:=]?\s*5(?:0[0-4]|29)\b/iu,
  /\b5(?:0[0-4]|29)\s+(?:internal server error|bad gateway|service unavailable|gateway time-?out|overloaded)/iu,
  /\binternal server error\b|\bbad gateway\b|\bservice (?:temporarily )?unavailable\b|\bgateway time-?out\b/iu,
  /\boverloaded(?:_error)?\b|\bserver (?:is )?overloaded\b|\bserverOverloaded\b/iu,
  // Google's status names (Gemini CLI): UNAVAILABLE is 503, INTERNAL is 500.
  /\bUNAVAILABLE\b|"status"\s*:\s*"INTERNAL"/u,
  // The network gone.
  /\bECONN(?:REFUSED|RESET|ABORTED)\b|\bENOTFOUND\b|\bEAI_AGAIN\b|\bETIMEDOUT\b|\bEHOSTUNREACH\b|\bENETUNREACH\b|\bENETDOWN\b/u,
  /\bfetch failed\b|\bfailed to fetch\b|\bsocket hang ?up\b|\bnetwork (?:request )?(?:error|failed|is unreachable)\b/iu,
  /\bstream disconnected\b|\bconnection (?:error|reset|refused|closed unexpectedly)\b|\bcould not resolve host\b|\bunable to connect\b|\bno internet\b/iu,
]

export function isCodevalancheCloudProviderOutage(input: CodevalancheCloudProviderOutageInput): boolean {
  const code = String(input.failedReason ?? "").trim()
  const message = String(input.message ?? "").trim()
  if (!code && !message) return false
  const all = `${code}\n${message}`
  if (NOT_AN_OUTAGE.some(pattern => pattern.test(all))) return false
  if (code && OUTAGE_CODE.test(code.toLowerCase())) return true
  return OUTAGE_WORDS.some(pattern => pattern.test(all))
}
