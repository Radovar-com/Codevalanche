import { readProofDetection, readProofPreparation } from "../../../lib/codevalanche/workspace/previewDataReplies.ts"
import { requestCodevalancheRoute } from "../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { codevalancheWorkspaceVisualProofRequests } from "../../../lib/generated/contracts/workspace-routes/index.ts"
import { hasVisualProofChanges, isVisualProofLocalUrl, selectVisualProofUrl } from "../../../lib/codevalanche/workspace/workspaceVisualProofPolicy.ts"
import { CODEVALANCHE_WORKSPACE_AUTHORITY_FIELD } from "../../../lib/codevalanche/workspace/codevalancheWorkspaceRequestAuthority.ts"
import { captureVisualProof } from "./codevalancheVisualProofCapture.ts"
import { previousVisualProof, readVisualProof, saveVisualProof, visualProofEnabled, visualProofKey } from "./codevalancheVisualProofStore.ts"

type CaptureInput = Parameters<typeof captureVisualProof>[0]
type Host = Pick<CaptureInput, "agent" | "tabEvents" | "open"> & { owner: (conversationId: string) => string | null }
const hosts = new Map<string, { host: Host; controller: AbortController }>()
const pending = new Set<string>()
export function registerVisualProofBrowser(workspaceId: string, host: Host): () => void {
  const entry = { host, controller: new AbortController() }
  hosts.set(workspaceId, entry)
  return () => { entry.controller.abort(); if (hosts.get(workspaceId) === entry) hosts.delete(workspaceId) }
}
function visualProofRequest(workspaceId: string, operation: keyof typeof codevalancheWorkspaceVisualProofRequests) {
  const { path, method } = codevalancheWorkspaceVisualProofRequests[operation](workspaceId)
  return { path: `${path}?${CODEVALANCHE_WORKSPACE_AUTHORITY_FIELD}=${encodeURIComponent(workspaceId)}`, method }
}
export function visualProofReadRequest(workspaceId: string) {
  return visualProofRequest(workspaceId, "GET")
}

/** Runs after a successful applied turn; pixels never enter transcript persistence or an AI request. */
export async function requestCompletedVisualProof(input: { workspaceId: string; conversationId: string; runId: string; changedPaths: readonly string[] }): Promise<void> {
  const binding = hosts.get(input.workspaceId)
  if (!binding || !hasVisualProofChanges(input.changedPaths) || !visualProofEnabled(input.workspaceId)) return
  const key = visualProofKey(input.workspaceId, input.conversationId, input.runId)
  if (pending.has(key)) return
  pending.add(key)
  const signal = AbortSignal.any([binding.controller.signal, AbortSignal.timeout(45_000)])
  const current = () => !signal.aborted && visualProofEnabled(input.workspaceId) && hosts.get(input.workspaceId) === binding
  try {
    if (await readVisualProof(key) || !current()) return
    const read = visualProofReadRequest(input.workspaceId)
    const readInit = { method: read.method, cache: "no-store", signal } as const
    const detectedResponse = await requestCodevalancheRoute(read.path, readInit)
    const detected = detectedResponse.ok ? readProofDetection(await detectedResponse.json()) : null
    if (!detected?.web || !current()) return
    const owner = binding.host.owner(input.conversationId)
    if (!owner) return
    const available = await binding.host.agent({ workspaceId: input.workspaceId, owner, action: "list" })
    if (!available.ok || available.result?.screenshotSupported !== true || !current()) return
    const prepare = visualProofRequest(input.workspaceId, "POST")
    const response = await requestCodevalancheRoute(prepare.path, {
      method: prepare.method, headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: true }), signal,
    })
    const prepared = response.ok ? readProofPreparation(await response.json()) : null
    if (!current()) return
    const base = { key, workspaceId: input.workspaceId, conversationId: input.conversationId, runId: input.runId }
    if (prepared?.status !== "ready" || typeof prepared.url !== "string" || !isVisualProofLocalUrl(prepared.url)) {
      await saveVisualProof({ ...base, status: "unavailable" }); return
    }
    const listing = await binding.host.agent({ workspaceId: input.workspaceId, owner, action: "list" })
    const tabs = listing.ok && Array.isArray(listing.result?.tabs) ? listing.result.tabs as { url: string; visible?: unknown }[] : []
    const url = selectVisualProofUrl(prepared.url, input.changedPaths, tabs)
    if (!url || !current()) return
    const proof = await captureVisualProof({ ...binding.host, ...input, owner, url, signal })
    if (!current()) return
    // A restart invalidates even a capture at the same URL.
    const latestResponse = await requestCodevalancheRoute(read.path, readInit)
    const latest = latestResponse.ok ? readProofDetection(await latestResponse.json()) : null
    const sameLaunch = prepared.launchId ? latest?.session?.status === "running" && latest.session.launchId === prepared.launchId : latest?.url === prepared.url
    if (!proof || !sameLaunch || !current()) {
      await saveVisualProof({ ...base, status: "unavailable" }); return
    }
    const previous = await previousVisualProof(input.workspaceId, input.conversationId, proof.url)
    if (!current()) return
    await saveVisualProof({ ...base, ...proof, status: "captured", ...(previous ? { previousKey: previous.key } : {}) })
  } catch {
    // Optional local evidence must never change a task's outcome.
    return
  }
  finally { pending.delete(key) }
}
