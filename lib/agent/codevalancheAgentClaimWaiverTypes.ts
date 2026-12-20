export type CodevalancheAgentClaimWaiverGrant = {
  claimId: string
  reason: string
  actor: {
    id: string
    kind: "local_user" | "service_account" | "remote_user"
  }
  createdAt: string
}
