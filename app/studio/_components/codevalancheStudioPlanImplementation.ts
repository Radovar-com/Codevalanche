import {
  createCodevalancheNativePermissionFromCatalog,
  type CodevalancheNativePermission,
  type CodevalancheNativePermissionCatalog,
} from "../../../lib/ai/codevalancheNativePermission.ts"
import {
  describeCodevalancheStudioPermissionModePresentation,
  listCodevalancheStudioPermissionModeIds,
  resolveCodevalancheStudioHarnessDefaultPermissionModeId,
} from "./codevalancheStudioPermissionModes.ts"

/**
 * f63 ("Implement plan"): a conversation in a harness's plan mode
 * whose last word is the agent's answer gets one button that leaves plan mode
 * and asks the agent to carry the plan out. The plan itself is the answer in
 * the transcript, and the conversation keeps its own permission mode, so the
 * offer comes back after a restart exactly as it was left.
 */
export type CodevalancheStudioPlanImplementationEntry = {
  readonly author: "person" | "agent" | "other"
  readonly body: string
  readonly failed?: boolean
}

export function isCodevalancheStudioPlanPermission(permission: CodevalancheNativePermission | null | undefined): boolean {
  if (!permission) return false
  return describeCodevalancheStudioPermissionModePresentation({ harnessId: permission.contractId, modeId: permission.value })?.icon === "plan"
}

/** The mode the plan is carried out in: the harness's own default, else its first mode that is not a plan mode. */
function resolveCodevalancheStudioPlanImplementationPermission(input: {
  readonly harnessId: string | null | undefined
  readonly catalog: CodevalancheNativePermissionCatalog | null | undefined
  readonly advertisedModeIds: readonly string[]
}): CodevalancheNativePermission | null {
  const listed = listCodevalancheStudioPermissionModeIds({ harnessId: input.harnessId, advertisedModeIds: input.advertisedModeIds })
  const isPlan = (modeId: string) => describeCodevalancheStudioPermissionModePresentation({ harnessId: input.harnessId, modeId })?.icon === "plan"
  const fallback = resolveCodevalancheStudioHarnessDefaultPermissionModeId({ harnessId: input.harnessId, listedModeIds: listed })
  const candidates = [...(fallback && !isPlan(fallback) ? [fallback] : []), ...listed.filter((id) => !isPlan(id))]
  for (const profileId of candidates) {
    const permission = createCodevalancheNativePermissionFromCatalog({ catalog: input.catalog, harnessId: input.harnessId, profileId })
    if (permission) return permission
  }
  return null
}

export function resolveCodevalancheStudioPlanImplementationOffer(input: {
  readonly permission: CodevalancheNativePermission | null | undefined
  readonly catalog: CodevalancheNativePermissionCatalog | null | undefined
  readonly advertisedModeIds: readonly string[]
  readonly entries: readonly CodevalancheStudioPlanImplementationEntry[]
  readonly busy: boolean
}): CodevalancheNativePermission | null {
  if (input.busy || !isCodevalancheStudioPlanPermission(input.permission)) return null
  const last = input.entries.filter((entry) => entry.author !== "other" && entry.body.trim()).at(-1)
  if (!last || last.author !== "agent" || last.failed) return null
  return resolveCodevalancheStudioPlanImplementationPermission({
    harnessId: input.permission?.contractId, catalog: input.catalog, advertisedModeIds: input.advertisedModeIds,
  })
}

/** What goes out: the localized request, then whatever the person had already written. */
export function buildCodevalancheStudioPlanImplementationMessage(request: string, draft: string): string {
  const extra = draft.trim()
  return extra ? `${request}\n\n${extra}` : request
}
