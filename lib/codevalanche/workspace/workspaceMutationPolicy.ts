export type CodevalancheWorkspaceMutationPolicy =
  | { kind: "code"; sourceLabel: string; allowExistingBlockingIssues?: boolean }
  | { kind: "knowledge"; sourceLabel: string }
  | { kind: "system"; sourceLabel: string; justification: string }

export function codeMutationPolicy(
  sourceLabel: string,
  options: { allowExistingBlockingIssues?: boolean } = {},
): CodevalancheWorkspaceMutationPolicy {
  return options.allowExistingBlockingIssues
    ? { kind: "code", sourceLabel, allowExistingBlockingIssues: true }
    : { kind: "code", sourceLabel }
}

export function systemMutationPolicy(
  sourceLabel: string,
  justification: string,
): CodevalancheWorkspaceMutationPolicy {
  return { kind: "system", sourceLabel, justification }
}

export function snapshotRestoreMutationPolicy(snapshotId: string): CodevalancheWorkspaceMutationPolicy {
  return {
    kind: "code",
    sourceLabel: `snapshot restore ${snapshotId}`,
  }
}

export function buildMutationPolicyAuditMetadata(policy: CodevalancheWorkspaceMutationPolicy) {
  return {
    policyKind: policy.kind,
    policySourceLabel: policy.sourceLabel,
    ...(policy.kind === "system" ? { systemJustification: policy.justification } : {}),
  }
}
