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
