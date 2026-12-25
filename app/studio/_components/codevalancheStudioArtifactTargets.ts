import { formatCodevalancheStudioModelIdAsName } from "./codevalancheStudioResolvedModelSelection.ts"
import { artifactKind, safeArtifactPath } from "../../../lib/codevalanche/workspace/workspaceArtifactsModel.ts"
import { isStudioAssistantAbsoluteFileHref, resolveStudioAssistantAbsoluteFilePath } from "./codevalancheStudioAssistantFileLinks.ts"
import { isCodevalancheConnectionInstanceId } from "../../../lib/ai/codevalancheConnectionIdentity.ts"
import { CODEVALANCHE_MODEL_SOURCE_NAME_BY_DRIVER_ID } from "../../../lib/desktop/codevalancheDesktopModelSource.ts"
import { readCodevalancheDesktopModelsAuthoritySnapshot } from "../../../lib/desktop/codevalancheDesktopModelsAuthoritySnapshot.ts"
import { flattenDesktopModelOptions } from "../../../lib/desktop/codevalancheDesktopModelPickerBridge.ts"

export function studioArtifactTarget(href: string | undefined, scope: { workspaceId: string; workspaceRoot: string }): string | null {
  if (!href) return null
  let path: string | null = null
  if (/^\/studio(?:[?#]|$)/u.test(href)) {
    const query = new URL(href, "http://studio.local").searchParams
    if (query.get("workspaceId") && query.get("workspaceId") !== scope.workspaceId) return null
    path = query.get("path")
  } else if (isStudioAssistantAbsoluteFileHref(href)) path = resolveStudioAssistantAbsoluteFilePath(href, scope.workspaceRoot)
  else if (!/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/iu.test(href)) {
    try { path = decodeURIComponent(href.replace(/[?#].*$/u, "").replace(/(?::\d+){1,2}$/u, "")) } catch { return null }
  }
  return path && safeArtifactPath(path) && artifactKind(path) ? safeArtifactPath(path) : null
}

/** A record's agent is often the run's picker id ("claude:claude-opus-5-5"): show its label, as the coordinator does. */
export function artifactAgentLabel(agent: string | undefined): string | undefined {
  if (!agent) return agent
  // An Automatic run is signed with its connection's opaque id: name the provider, or nobody.
  if (isCodevalancheConnectionInstanceId(agent)) {
    const entry = readCodevalancheDesktopModelsAuthoritySnapshot()?.presentation?.configuredConnectionInventory?.entries
      .find(row => row.connectionId === agent)
    const names: Partial<Record<string, string>> = CODEVALANCHE_MODEL_SOURCE_NAME_BY_DRIVER_ID
    return entry && names[entry.driverId] || undefined
  }
  const local = /^ggml-org\/([^/]+?)-gguf(?::[^/]+)?$/iu.exec(agent)
  if (local) return formatCodevalancheStudioModelIdAsName(local[1]).replace(/\bA?\d+b\b/giu, n => n.toUpperCase())
  return flattenDesktopModelOptions().find(model => model.id === agent && !model.isStaticPlaceholder)?.label ?? (/^[a-z0-9-]+:\S+$/iu.test(agent) ? formatCodevalancheStudioModelIdAsName(agent) : agent)
}
