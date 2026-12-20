import {
  getCodevalancheAgentCapabilityPermissionRequirement,
  type CodevalancheAgentPermissionScope,
} from "./codevalancheAgentPlatformKernel.ts"
import {
  buildCodevalancheRuntimeTruthMutationError,
  type CodevalancheRuntimeTruth,
} from "./codevalancheAgentRuntimeTruth.ts"

export function buildCodevalancheAgentRuntimeTruthMutationRejection(input: {
  runtimeTruth?: CodevalancheRuntimeTruth
  capabilityOrScope: string
  requestId: string
  runId: string | null
}) {
  if (!isCodevalancheAgentMutatingCapabilityOrScope(input.capabilityOrScope)) return null
  const truth = input.runtimeTruth
  if (truth?.truthMode === "durable") return null
  return {
    requestId: input.requestId,
    ok: false,
    runId: input.runId,
    ...(truth ? { runtimeTruth: truth } : {}),
    error: buildCodevalancheRuntimeTruthMutationError(truth ?? { truthMode: "missing" }),
  }
}

function isCodevalancheAgentMutatingCapabilityOrScope(value: string): boolean {
  return isCodevalancheAgentMutatingPermissionScope(value as CodevalancheAgentPermissionScope) ||
    isCodevalancheAgentMutatingCapability(value)
}

export function isCodevalancheAgentMutatingCapability(capabilityId: string): boolean {
  const requirement = getCodevalancheAgentCapabilityPermissionRequirement(capabilityId)
  return requirement ? isCodevalancheAgentMutatingPermissionScope(requirement.scope) : false
}

export function isCodevalancheAgentMutatingPermissionScope(scope: CodevalancheAgentPermissionScope): boolean {
  return scope === "fs.write" ||
    scope === "git.write" ||
    scope === "terminal.exec" ||
    scope === "remote.execute" ||
    scope === "plugin.execute" ||
    scope === "background" ||
    scope === "secrets.read"
}
