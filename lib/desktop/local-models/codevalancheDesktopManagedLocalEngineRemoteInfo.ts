import { createCodevalancheOutboundFetch } from "../../runtime/codevalancheOutboundHttpClient.ts"
import { findCodevalancheDesktopLocalAiCatalogModel } from "../codevalancheDesktopLocalAiCatalog.ts"
import {
  buildCodevalancheEngineArchitectureUnavailableReason,
  isCodevalancheEngineArchitectureRunnable,
} from "./codevalancheDesktopManagedLocalEngineArchitecture.ts"
import { buildHuggingFaceResolveUrl } from "./codevalancheDesktopManagedLocalEngineHttp.ts"
import type { CodevalancheManagedEngineRemoteModelInfo } from "../codevalancheDesktopManagedLocalEngineTypes.ts"

/**
 * The model-source probe is an artifact read: HEAD against a public CDN that
 * answers with a redirect chain to the storage host. `artifact_download` is the
 * one outbound class that permits redirect following, and it pins DNS and
 * refuses non-public addresses, so a poisoned catalog entry cannot turn this
 * probe into an internal-network scan.
 */
const codevalancheManagedEngineRemoteInfoFetch = createCodevalancheOutboundFetch("artifact_download")

/**
 * Check whether a model's GGUF is actually downloadable right now (repo reachable,
 * real size, and whether the host supports resumable Range requests).
 */
export async function getCodevalancheManagedLocalEngineModelRemoteInfo(
  modelTag: string,
): Promise<CodevalancheManagedEngineRemoteModelInfo> {
  const model = findCodevalancheDesktopLocalAiCatalogModel(modelTag)
  if (!model) {
    return { modelTag, modelId: modelTag, available: false, sizeBytes: 0, resumable: false, reason: "Unknown model." }
  }
  const base = { modelTag: model.tag, modelId: model.modelId }
  if (!model.gguf) {
    return { ...base, available: false, sizeBytes: 0, resumable: false, reason: "Not offered as a local download yet." }
  }
  // Runnability gate: there is no point downloading a model the local engine
  // cannot load. This is deterministic, so check it before the network probe.
  if (!isCodevalancheEngineArchitectureRunnable(model.tag)) {
    return {
      ...base,
      available: false,
      sizeBytes: model.gguf.sizeBytes,
      resumable: false,
      reason: buildCodevalancheEngineArchitectureUnavailableReason(model.label),
    }
  }
  const url = buildHuggingFaceResolveUrl(model.gguf.repo, model.gguf.file)
  const controller = new AbortController()
  const timeoutHandle = setTimeout(() => controller.abort(), 8000)
  try {
    const response = await codevalancheManagedEngineRemoteInfoFetch(url, {
      method: "HEAD",
      redirect: "follow",
      signal: controller.signal,
    })
    if (!response.ok) {
      return { ...base, available: false, sizeBytes: model.gguf.sizeBytes, resumable: false, reason: `Source returned HTTP ${response.status}.` }
    }
    const linkedSize = Number(response.headers.get("x-linked-size"))
    const contentLength = Number(response.headers.get("content-length"))
    const sizeBytes = Number.isFinite(linkedSize) && linkedSize > 0
      ? linkedSize
      : Number.isFinite(contentLength) && contentLength > 0
        ? contentLength
        : model.gguf.sizeBytes
    const resumable = (response.headers.get("accept-ranges") || "").toLowerCase().includes("bytes")
    return { ...base, available: true, sizeBytes, resumable, reason: null }
  } catch (error) {
    const reason = error instanceof Error && error.name === "AbortError"
      ? "Source check timed out."
      : error instanceof Error
        ? error.message
        : "Source is not reachable."
    return { ...base, available: false, sizeBytes: model.gguf.sizeBytes, resumable: false, reason }
  } finally {
    clearTimeout(timeoutHandle)
  }
}
