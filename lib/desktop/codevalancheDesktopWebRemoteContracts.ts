export type WebRemoteBrowser = Readonly<{ requestId: string; browser: string; os: string; lastUsedAt: number | null }>
export type WebRemotePending = Readonly<{ requestId: string; browser: string; os: string; code: string; expiresAt: number }>
export type WebRemoteSnapshot = Readonly<{
  available: boolean
  enabled: boolean
  relay: string
  browsers: readonly WebRemoteBrowser[]
  /** Confirmed in the browser: the PC may approve these. */
  pending: readonly WebRemotePending[]
  /** Reached the PC with the code; the browser user has not confirmed yet. */
  matching: readonly WebRemotePending[]
}>
export type WebRemoteOwnerCommand =
  | { action: "enable" | "disable" | "open-pairing" | "logout-all" }
  | { action: "approve"; requestId: string; code: string }
  | { action: "deny" | "revoke"; requestId: string }
/** What the PC shows: a code the user types in the browser. */
export type WebRemoteInvitation = Readonly<{ code: string; expiresAt: number }>
export type WebRemoteOwnerResult = Readonly<{
  ok: boolean
  state?: WebRemoteSnapshot
  invitation?: WebRemoteInvitation
  error?: string
}>
