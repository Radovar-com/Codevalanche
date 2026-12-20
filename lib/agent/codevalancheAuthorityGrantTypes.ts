import type { CodevalancheAgentPermissionScope, CodevalancheAgentRunStartedPayload } from "./codevalancheAgentWireTypes.ts"

export type GrantSource =
  | "ui-approval"
  | "saved-grant"
  | "one-time-grant"
  | "native-harness"
  | "mode-allow"
  | "project-rule"
  | "policy-auto"
  | "entitlement"

export type GrantExpiry =
  | { kind: "point-in-time"; eventSeq: number }
  | { kind: "lease-bound"; expiresAt: string }
  | { kind: "session-entitlement"; validUntil: string }

export type EntitlementBasis =
  | {
      kind: "roles"
      globalRoles: string[]
      projectRoles: string[]
      validUntil?: string
    }
  | {
      kind: "service-account-policy"
      serviceAccountId: string
      policyId: string
      scopes: CodevalancheAgentPermissionScope[]
    }
  | { kind: "none-checked" }

export type CodevalancheAuthorityGrant = {
  version: 1
  runId: string
  actor: CodevalancheAgentRunStartedPayload["actor"]
  workspace: CodevalancheAgentRunStartedPayload["workspace"]
  capability: {
    id: string
    scope: CodevalancheAgentPermissionScope
  }
  riskKey: string | null
  source: GrantSource
  backing: {
    kind: "approval-event" | "tool-policy-grant" | "permission-snapshot" | "remote-consent" | "workspace-tool-policy" | "studio-approval" | "native-permission"
    ref: string
    eventSeq?: number
  }
  entitlementBasis: EntitlementBasis
  expiry: GrantExpiry
}
