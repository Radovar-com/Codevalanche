export type { WebRemoteInvitation, WebRemoteOwnerResult, WebRemotePending, WebRemoteSnapshot } from "../generated/contracts/web-remote-view.ts"
export type WebRemoteOwnerCommand =
  | { action: "enable" | "disable" | "open-pairing" | "logout-all" }
  | { action: "approve"; requestId: string; code: string }
  | { action: "deny" | "revoke"; requestId: string }
