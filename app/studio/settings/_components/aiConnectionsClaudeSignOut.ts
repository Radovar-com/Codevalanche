/**
 * Bug 13 (5 Dec 2026, 1.1.78.2): Sign out on the Claude connection always
 * turned the connection's new runs off afterwards. A connection whose runs are
 * off is not observed, so its sign-in stayed "Not observed", the page offered
 * only "Enable" instead of Sign in until Settings was reopened, and that extra
 * write, made with the revision read before the sign-out, failed and showed
 * "The action could not be completed" beside the Sign in panel.
 *
 * Now: a sign-out the CLI confirms leaves the connection as it is and refreshes
 * the page at once (it shows Not signed in with Sign in). Only a sign-out that
 * could not be confirmed still turns new runs off, so they are refused.
 */
type ClaudeSignOutOutcome = "signed_out" | "unverified"

export async function signOutClaudeConnection(deps: Readonly<{
  logout: () => Promise<{ signedIn?: boolean }>
  refresh: () => Promise<unknown> | void
}>): Promise<ClaudeSignOutOutcome> {
  const signedOut = !(await deps.logout()).signedIn
  if (!signedOut) return "unverified"
  await deps.refresh()
  return "signed_out"
}
