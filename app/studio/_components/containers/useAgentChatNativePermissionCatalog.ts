"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import type { CodevalancheNativePermissionCatalog } from "../../../../lib/ai/codevalancheNativePermission.ts"
import { canRequestCodevalancheStudioIdentityScopedRead } from "../boot/codevalancheStudioComposerBootFocus.ts"
import {
  buildCodevalancheStudioNativePermissionScopeKey,
  CODEVALANCHE_STUDIO_PERMISSION_FOLLOW_UP_DELAY_MS,
  fetchCodevalancheStudioNativePermissionCatalog,
  preloadCodevalancheStudioNativePermissionCatalog,
  readCodevalancheStudioNativePermissionCatalogCache,
  writeCodevalancheStudioNativePermissionCatalogCache,
  type CodevalancheStudioNativePermissionScope,
  type CodevalancheStudioNativePermissionVocabulary,
  type CodevalancheStudioNativePermissionDiscoveryStatus,
} from "../codevalancheStudioNativePermissionModel.ts"

/**
 * The last answer per scope. Choosing another chat shows it at once and the
 * visit's own request replaces it: without this, every selection held Send for
 * the 2-5 seconds a catalog read takes.
 */
const REMEMBERED_CATALOG_MS = 10 * 60_000
const rememberedCatalogs = new Map<string, { catalog: CodevalancheNativePermissionCatalog; atMs: number }>()

function readRememberedCatalog(scopeKey: string): CodevalancheNativePermissionCatalog | null {
  const remembered = rememberedCatalogs.get(scopeKey)
  if (!remembered) return null
  if (Date.now() - remembered.atMs < REMEMBERED_CATALOG_MS) return remembered.catalog
  rememberedCatalogs.delete(scopeKey)
  return null
}

export function useAgentChatNativePermissionCatalog(input: {
  scope: CodevalancheStudioNativePermissionScope
  identityAdmitted: boolean
}) {
  const scopeKey = buildCodevalancheStudioNativePermissionScopeKey(input.scope)
  // The serialized primitive, rather than model-option object identity, owns a
  // visit. Streaming rerenders cannot starve its discovery request.
  const scope = useMemo(() => JSON.parse(scopeKey) as CodevalancheStudioNativePermissionScope, [scopeKey])
  const admitted = canRequestCodevalancheStudioIdentityScopedRead({ identityAdmitted: input.identityAdmitted })
    && Boolean(scope.harnessId && (scope.modelChoice || scope.modelId))
  const [revision, setRevision] = useState(0)
  const key = JSON.stringify([scopeKey, admitted, revision])
  const owner = useRef({ key, operation: 0 })
  if (owner.current.key !== key) owner.current = { key, operation: 0 }
  const visit = owner.current
  const [state, setState] = useState<{
    visit: typeof visit | null
    operation: number
    catalog: CodevalancheNativePermissionCatalog | null
    vocabulary: CodevalancheStudioNativePermissionVocabulary | null
    status: CodevalancheStudioNativePermissionDiscoveryStatus
  }>({ visit: null, operation: 0, catalog: null, vocabulary: null, status: "idle" })

  useEffect(() => {
    const controller = new AbortController()
    const operation = ++visit.operation
    const current = () => owner.current === visit && visit.operation === operation && !controller.signal.aborted
    const retire = () => {
      controller.abort()
      if (visit.operation === operation) visit.operation += 1
    }
    if (!admitted) return retire
    const vocabulary = readCodevalancheStudioNativePermissionCatalogCache(scope)
    const remembered = readRememberedCatalog(scopeKey)
    setState({ visit, operation, catalog: remembered, vocabulary, status: remembered ? "ready" : "loading" })
    let followUp: ReturnType<typeof setTimeout> | null = null
    const request = { workspaceId: scope.workspaceId, workspaceRoot: scope.workspaceRoot,
      ...(scope.modelId ? { modelId: scope.modelId } : {}), ...(scope.modelChoice ? { modelChoice: scope.modelChoice } : {}), harnessId: scope.harnessId, connectionId: scope.connectionId }
    void preloadCodevalancheStudioNativePermissionCatalog({ ...request, signal: controller.signal }).then(result => {
      if (!current()) return
      if (result.status === "ready") {
        const freshVocabulary = writeCodevalancheStudioNativePermissionCatalogCache(scope, result.catalog)
        rememberedCatalogs.set(scopeKey, { catalog: result.catalog, atMs: Date.now() })
        setState({ visit, operation, catalog: result.catalog, vocabulary: freshVocabulary, status: "ready" })
        if (!result.revalidating) return
        // The host answered from its last qualified snapshot and is re-qualifying
        // the binary behind it. One plain request, after the boot path has
        // cleared the connection pool, replaces the snapshot with the live
        // answer; a failed follow-up keeps the snapshot (it was qualified) and
        // is not an error of this visit.
        followUp = setTimeout(() => {
          followUp = null
          void fetchCodevalancheStudioNativePermissionCatalog({ ...request, signal: controller.signal }).then(fresh => {
            if (!current() || fresh.status !== "ready") return
            const revalidatedVocabulary = writeCodevalancheStudioNativePermissionCatalogCache(scope, fresh.catalog)
            rememberedCatalogs.set(scopeKey, { catalog: fresh.catalog, atMs: Date.now() })
            setState({ visit, operation, catalog: fresh.catalog, vocabulary: revalidatedVocabulary, status: "ready" })
          })
        }, CODEVALANCHE_STUDIO_PERMISSION_FOLLOW_UP_DELAY_MS)
      } else {
        rememberedCatalogs.delete(scopeKey)
        setState({ visit, operation, catalog: null, vocabulary, status: "error" })
      }
    })
    return () => {
      if (followUp !== null) clearTimeout(followUp)
      retire()
    }
  }, [admitted, scope, scopeKey, visit])

  const current = admitted && state.visit === visit && state.operation === visit.operation
  const policyReady = current && state.status === "ready" && state.catalog !== null
  return {
    catalog: policyReady ? state.catalog : null,
    vocabulary: current ? state.vocabulary : null,
    status: (admitted ? current ? state.status : "loading" : "idle") as CodevalancheStudioNativePermissionDiscoveryStatus,
    policyReady,
    isPolicyCurrent: () => policyReady && owner.current === visit && state.operation === visit.operation,
    retry: () => {
      if (owner.current !== visit) return
      // Withdraw authority immediately, before React processes the Retry render.
      visit.operation += 1
      rememberedCatalogs.delete(scopeKey)
      setRevision(previous => previous + 1)
    },
  }
}
