"use client"
import { PageCapture } from "../../../lib/generated/contracts/workspace-routes/artifact-replies.ts"
import { createContext, useContext, useLayoutEffect, useRef } from "react"
import { postStudioPage } from "./codevalancheStudioPageRequests.ts"
import { classifyCodevalancheModelSelection } from "@/lib/ai/codevalancheProviderContracts.ts"
import { resolveCodevalancheProviderCapability } from "@/lib/ai/codevalancheProviderCapabilityRegistry.ts"
import { SUPPORTED_AI_PROVIDER_IDS } from "@/lib/ai/textModelProviderIds.ts"
import { resolveTextModelCapabilityProfile } from "@/lib/ai/providers/capabilities.ts"
import type { PageThread } from "@/lib/desktop/codevalanchePageThreads.ts"
import type { CodevalancheSideChatParentModel } from "./codevalancheStudioSideChatModelRecovery.ts"

export const PageCommentModel = createContext<CodevalancheSideChatParentModel | null>(null)

// The excerpt comes from a sandboxed page. Only the bounded geometry is relevant.
// Older anchors without a scroll offset cannot reliably identify the pixels to send.
function region(excerpt: string) {
  const match = /^<!--cv-region (\d{1,4}) (\d{1,4}) (\d{1,4}) (\d{1,4}) (\d{1,4}) (\d{1,4}) -?\d{1,7} -?\d{1,7}--><!--cv-size \d{1,7} \d{1,7}--><!--cv-scroll (\d{1,7}) (\d{1,7})-->/u.exec(excerpt)
  if (!match) return null
  const [x, y, w, h, width, height, scrollX, scrollY] = match.slice(1).map(Number)
  if (width < 32 || height < 32 || width > 2400 || height > 2400 || scrollX > 1_000_000 || scrollY > 1_000_000 ||
    w < 5 || h < 5 || x + w > width || y + h > height) return null
  return { x, y, w, h, viewport: { width, height, scrollX, scrollY } }
}

type Viewport = NonNullable<ReturnType<typeof region>>["viewport"]
type DocumentId = { workspaceId: string; pageId: string; version: number }

const captured = PageCapture.loose().partial({ width: true, height: true })

async function screenshot({ workspaceId, pageId, version }: DocumentId, viewport: Viewport, signal: AbortSignal) {
  const theme = document.documentElement.classList.contains("dark") ? "dark" : "light"
  const response = await postStudioPage({
    action: "capturePage", expectedWorkspaceId: workspaceId, pageId, version, ...viewport, theme,
  }, {
    timeoutMs: 15_000, signal,
  })
  if (!response.ok || signal.aborted) return null
  const body = captured.safeParse(await response.json()).data
  if (body?.ok !== true || body.workspaceId !== workspaceId || body.pageId !== pageId || body.version !== version ||
    body.png.length > 32_000_000 || !body.png.startsWith("iVBORw0KGgo")) return null
  const binary = atob(body.png)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i)
  const header = new DataView(bytes.buffer)
  if (header.getUint32(16) !== viewport.width || header.getUint32(20) !== viewport.height) return null
  return createImageBitmap(new Blob([bytes], { type: "image/png" }))
}

export { screenshot as capturePageBitmap }

async function crop(image: ImageBitmap, area: NonNullable<ReturnType<typeof region>>, index: number) {
  const { x, y, w, h, viewport } = area
  if (image.width !== viewport.width || image.height !== viewport.height) return null
  const canvas = document.createElement("canvas")
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext("2d")
  if (!ctx) return null
  ctx.drawImage(image, x, y, w, h, 0, 0, w, h)
  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/png"))
  return blob ? new File([blob], "region-" + (index + 1) + ".png", { type: "image/png" }) : null
}

// Group by viewport so several comments need only one render. Release each full
// page before requesting another. Only freshly encoded crops can reach chat.
async function captureRegions(doc: DocumentId, threads: readonly PageThread[], ids: string[], signal: AbortSignal) {
  const areas = ids.map(id => {
    const thread = threads.find(thread => thread.id === id)
    return thread?.anchor.version === doc.version ? region(thread.anchor.htmlExcerpt) : null
  })
  const groups = new Map(areas.flatMap(area => area ? [[JSON.stringify(area.viewport), area.viewport] as const] : []))
  const files: File[] = []
  for (const [key, viewport] of groups) {
    if (signal.aborted) break
    const image = await screenshot(doc, viewport, signal).catch(() => null)
    if (!image) continue
    try {
      for (const [index, area] of areas.entries()) {
        if (!area || signal.aborted || JSON.stringify(area.viewport) !== key) continue
        const file = await crop(image, area, index).catch(() => null)
        if (file) files[index] = file
      }
    } finally { image.close() }
  }
  return files.filter(Boolean)
}

// Native subscriptions such as Codex are not generic text runtimes. Their
// declaration lives in the same capability registry as the API families.
// A local model reads images only with its vision adapter, which the host
// reports on the model row (`seesImages`), never by the driver's capability.
export function pageCommentModelSeesImages(model: { modelId: string | null; seesImages?: boolean }) {
  return Boolean(model.modelId) && (model.seesImages === true || seesImages(model.modelId!))
}

function seesImages(modelId: string) {
  const selection = classifyCodevalancheModelSelection(modelId)
  if (selection.kind === "qualified" && !SUPPORTED_AI_PROVIDER_IDS.some(id => id === selection.driverId)) {
    return resolveCodevalancheProviderCapability(selection.driverId, "vision").status === "granted"
  }
  try { return resolveTextModelCapabilityProfile(modelId).nativeMultipartInput } catch { return false }
}

export function usePageCommentImages(workspaceId: string, conversationId: string | null, pageId: string) {
  const model = useContext(PageCommentModel)
  const lifetime = useRef<{ signal: AbortSignal; model: typeof model } | null>(null)
  useLayoutEffect(() => {
    const owner = new AbortController()
    lifetime.current = { signal: owner.signal, model }
    return () => owner.abort()
  }, [workspaceId, conversationId, pageId, model])
  return async (version: number, threads: readonly PageThread[], ids: string[]) => {
    const signal = lifetime.current?.signal
    if (!signal || signal.aborted || lifetime.current?.model !== model) return null
    if (!model?.isCurrent || model.workspaceId !== workspaceId || model.conversationId !== conversationId || !model.modelId) return []
    // A runtime accepting files does not necessarily see image pixels.
    if (!pageCommentModelSeesImages(model)) return []
    const files = await captureRegions({ workspaceId, pageId, version }, threads, ids, signal)
    return signal.aborted ? null : files
  }
}
