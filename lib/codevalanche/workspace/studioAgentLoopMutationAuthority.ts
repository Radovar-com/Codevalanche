import {
  deriveCodevalancheWorkspaceToolAuthorityGrant,
  type CodevalancheAuthorityGrant,
} from "../../agent/codevalancheAuthorityGrant.ts"
import type { CodevalancheWorkspaceAgentLoopWriteAuthorization } from "./studioAgentLoopPermission.ts"
import {
  isRatifiedCodevalancheWorkspaceAgentLoopWriteAuthorization,
  requestCodevalancheStudioRiskyWriteApproval,
  withCodevalancheStudioWriteAuthorizationCommitLease,
} from "./studioAgentLoopWriteAuthority.ts"
import { classifyCodevalancheWorkspaceAgentWriteRisk } from "./workspaceAgentPreflight.ts"
import { countWorkspacePreflightLines } from "./workspaceAgentPreflightDiff.ts"

type CodevalancheStudioMutationGrantBinding = Readonly<{
  runId: string
  writeAuthorization: CodevalancheWorkspaceAgentLoopWriteAuthorization
}>

const studioBindingByAuthorityGrant = new WeakMap<
  CodevalancheAuthorityGrant,
  CodevalancheStudioMutationGrantBinding
>()
const runIdByStudioWriteAuthorization = new WeakMap<
  CodevalancheWorkspaceAgentLoopWriteAuthorization,
  string
>()
let beforeStudioMutationCommitForTesting: (() => Promise<void>) | null = null

export function deriveCodevalancheStudioMutationAuthorityGrant(input: {
  workspace: { id: string; rootDir: string }
  runId: string
  toolName: string
  requiresHumanReview: boolean
  writeAuthorization?: CodevalancheWorkspaceAgentLoopWriteAuthorization | null
}): CodevalancheAuthorityGrant {
  if (!isRatifiedCodevalancheWorkspaceAgentLoopWriteAuthorization(input.writeAuthorization)) {
    throw new Error(
      "authority.denied: Studio workspace mutation requires server-ratified write authorization.",
    )
  }
  const writeAuthorization = input.writeAuthorization
  const serverAuthority = writeAuthorization.serverAuthority
  const grant = deriveCodevalancheWorkspaceToolAuthorityGrant({
    actor: { id: serverAuthority.userId, kind: serverAuthority.actorKind },
    workspace: {
      id: input.workspace.id,
      rootRef: `local:${input.workspace.rootDir}`,
      conversationId: input.runId,
    },
    toolName: input.toolName,
    writeAccess: true,
    requiresHumanReview: input.requiresHumanReview || writeAuthorization.requiresHumanReview === true,
    tokenPresent: true,
    riskKey: writeAuthorization.permissionRef,
    grantSource: mapStudioWriteAuthorizationSource(writeAuthorization),
    backingKind: "studio-approval",
    backingRef: writeAuthorization.permissionRef,
    entitlementBasis: {
      kind: "roles",
      globalRoles: [...serverAuthority.globalRoles],
      projectRoles: [...serverAuthority.projectRoles],
      validUntil: serverAuthority.validUntil,
    },
    expiry: { kind: "session-entitlement", validUntil: serverAuthority.validUntil },
  })
  if (!grant) {
    throw new Error(
      "authority.denied: Studio workspace mutation requires a replayable authority grant.",
    )
  }
  return bindCodevalancheStudioAuthorizationToMutationGrant({
    authorityGrant: grant,
    writeAuthorization,
    runId: input.runId,
  })
}

/**
 * Keeps the Studio authorization server-only while binding it to the exact
 * filesystem grant that reaches the mutation floor. A serialized or cloned
 * grant deliberately loses this WeakMap ratification and is rejected.
 */
function bindCodevalancheStudioAuthorizationToMutationGrant(input: {
  authorityGrant: CodevalancheAuthorityGrant
  writeAuthorization: CodevalancheWorkspaceAgentLoopWriteAuthorization
  runId: string
}) {
  const { authorityGrant, writeAuthorization } = input
  const runId = input.runId.trim()
  if (authorityGrant.backing.kind !== "studio-approval") {
    throw new Error("authority.denied: Studio mutation grants require an explicit Studio backing kind.")
  }
  if (
    !runId ||
    runId !== input.runId ||
    authorityGrant.runId !== runId ||
    authorityGrant.capability.scope !== "fs.write" ||
    authorityGrant.workspace.id !== writeAuthorization.workspaceId ||
    authorityGrant.backing.ref !== writeAuthorization.permissionRef ||
    !isRatifiedCodevalancheWorkspaceAgentLoopWriteAuthorization(writeAuthorization)
  ) {
    throw new Error("authority.denied: Studio mutation grant could not be bound to current write permission.")
  }
  const previouslyBoundRunId = runIdByStudioWriteAuthorization.get(writeAuthorization)
  if (previouslyBoundRunId && previouslyBoundRunId !== runId) {
    throw new Error(
      "authority.denied: Studio write authorization is already bound to a different run.",
    )
  }
  if (!previouslyBoundRunId) {
    runIdByStudioWriteAuthorization.set(writeAuthorization, runId)
  }
  studioBindingByAuthorityGrant.set(authorityGrant, Object.freeze({
    runId,
    writeAuthorization,
  }))
  Object.freeze(authorityGrant.workspace)
  Object.freeze(authorityGrant.capability)
  Object.freeze(authorityGrant.backing)
  Object.freeze(authorityGrant)
  return authorityGrant
}

/**
 * Revalidates live Studio policy at the last common workspace write boundary.
 * Non-Studio grants retain their existing authority rules.
 */
export function assertCodevalancheStudioMutationGrantIsCurrent(input: {
  authorityGrant: CodevalancheAuthorityGrant
  workspaceId: string
  turnId?: string | null
}) {
  const { authorityGrant } = input
  const binding = studioBindingByAuthorityGrant.get(authorityGrant)
  if (!binding && authorityGrant.backing.kind !== "studio-approval") return
  const writeAuthorization = binding?.writeAuthorization
  if (
    !binding ||
    !writeAuthorization ||
    authorityGrant.backing.kind !== "studio-approval" ||
    authorityGrant.capability.scope !== "fs.write" ||
    authorityGrant.workspace.id !== input.workspaceId ||
    writeAuthorization.workspaceId !== input.workspaceId ||
    authorityGrant.backing.ref !== writeAuthorization.permissionRef ||
    !isRatifiedCodevalancheWorkspaceAgentLoopWriteAuthorization(writeAuthorization)
  ) {
    throw new Error("authority.denied: Studio write permission is no longer current at the mutation boundary.")
  }
  assertCodevalancheStudioMutationGrantMatchesTurn({
    authorityGrant,
    boundRunId: binding.runId,
    turnId: input.turnId,
  })
}

export function assertCodevalancheStudioMutationRiskIsAuthorized(input: {
  authorityGrant?: CodevalancheAuthorityGrant | null
  workspaceId: string
  files: readonly {
    relativePath: string
    previousContent: string | null
    content: string | null
  }[]
}) {
  const authorityGrant = input.authorityGrant
  if (!authorityGrant) return
  const binding = studioBindingByAuthorityGrant.get(authorityGrant)
  if (!binding && authorityGrant.backing.kind !== "studio-approval") return
  if (!binding) {
    throw new Error("authority.denied: risky-write admission lost its server-only Studio binding.")
  }
  const riskyPaths = input.files.flatMap((file) => {
    const previousLineCount = countWorkspacePreflightLines(file.previousContent || "")
    const nextLineCount = countWorkspacePreflightLines(file.content || "")
    const assessment = classifyCodevalancheWorkspaceAgentWriteRisk({
      path: file.relativePath,
      operation: file.previousContent === null ? "create" : "update",
      previousLineCount,
      nextLineCount,
      lineDelta: nextLineCount - previousLineCount,
    })
    return assessment.riskLevel === "high" ? [file.relativePath] : []
  })
  if (riskyPaths.length === 0) return
  requestCodevalancheStudioRiskyWriteApproval({
    authorization: binding.writeAuthorization,
    workspaceId: input.workspaceId,
    riskyPaths,
  })
}

export function withCodevalancheStudioMutationGrantCommitLease<T>(input: {
  authorityGrant: CodevalancheAuthorityGrant | null | undefined
  workspaceId: string
  turnId?: string | null
  commit: () => Promise<T>
}): Promise<T> {
  const authorityGrant = input.authorityGrant
  if (!authorityGrant) return input.commit()
  const binding = studioBindingByAuthorityGrant.get(authorityGrant)
  if (!binding && authorityGrant.backing.kind !== "studio-approval") {
    return input.commit()
  }
  const writeAuthorization = binding?.writeAuthorization
  if (
    !binding ||
    !writeAuthorization ||
    authorityGrant.backing.kind !== "studio-approval" ||
    authorityGrant.workspace.id !== input.workspaceId ||
    writeAuthorization.workspaceId !== input.workspaceId ||
    authorityGrant.backing.ref !== writeAuthorization.permissionRef
  ) {
    return Promise.reject(new Error(
      "authority.denied: Studio mutation grant lost its server-only commit binding.",
    ))
  }
  try {
    assertCodevalancheStudioMutationGrantMatchesTurn({
      authorityGrant,
      boundRunId: binding.runId,
      turnId: input.turnId,
    })
  } catch (error) {
    return Promise.reject(error)
  }
  return withCodevalancheStudioWriteAuthorizationCommitLease({
    authorization: writeAuthorization,
    workspaceId: input.workspaceId,
    commit: async () => {
      await beforeStudioMutationCommitForTesting?.()
      return input.commit()
    },
  })
}

function assertCodevalancheStudioMutationGrantMatchesTurn(input: {
  authorityGrant: CodevalancheAuthorityGrant
  boundRunId: string
  turnId?: string | null
}) {
  const turnId = input.turnId?.trim()
  if (
    !turnId ||
    turnId !== input.turnId ||
    input.authorityGrant.runId !== input.boundRunId ||
    turnId !== input.boundRunId
  ) {
    throw new Error(
      "authority.denied: Studio mutation grant does not match the exact run/turn at the mutation boundary.",
    )
  }
}

function mapStudioWriteAuthorizationSource(
  authorization: CodevalancheWorkspaceAgentLoopWriteAuthorization,
) {
  void authorization
  return "one-time-grant" as const
}
