export type CodevalancheAccountSessionEvidence = {
  readonly email?: string | null
  readonly authProvider?: string | null
  readonly identitySource?: string | null
  readonly identityAdapter?: string | null
}

const LOCAL_IDENTITY = /(?:^|[-_])(local|guest)(?:$|[-_])/iu

export function isCodevalancheRealAccountSession(
  session: CodevalancheAccountSessionEvidence | null | undefined,
): boolean {
  const email = session?.email?.trim() || ""
  if (!email || email.toLowerCase().endsWith("@codevalanche.local")) return false
  for (const value of [session?.authProvider, session?.identitySource, session?.identityAdapter]) {
    if (typeof value === "string" && LOCAL_IDENTITY.test(value)) return false
  }
  return true
}

/**
 * The account service's id for a session. `userId` names whose local projects
 * the session opens, which for an account that took over Guest's is not it.
 */
type AccountUserSession = { readonly userId: string; readonly accountUserId?: string }
export function accountUserIdOf(session: AccountUserSession): string
export function accountUserIdOf(session: AccountUserSession | null | undefined): string | undefined
export function accountUserIdOf(session: AccountUserSession | null | undefined): string | undefined {
  return session?.accountUserId ?? session?.userId
}
