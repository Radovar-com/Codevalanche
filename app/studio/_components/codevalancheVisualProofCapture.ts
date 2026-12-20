import type { CodevalancheBrowserAction, CodevalancheBrowserToolResult } from "../../../lib/desktop/codevalancheDesktopBrowserTools.ts"
import { requireCodevalancheStudioBrowserScreenshotBlob } from "./codevalancheStudioBrowserScreenshot.ts"
import { buildCodevalancheNativeAnnotationSessionKey } from "../../../lib/codevalanche/workspace/workspacePreviewInspectorProtocol.ts"
import { isVisualProofLocalUrl } from "../../../lib/codevalanche/workspace/workspaceVisualProofPolicy.ts"

type ProofBrowser = {
  agent: (request: CodevalancheBrowserAction & { workspaceId: string; owner?: string }) => Promise<CodevalancheBrowserToolResult>
  tabEvents: (listener: (event: { tabId?: unknown; type?: unknown }) => void) => () => void
  open: (url: string, options: { signal: AbortSignal; timeoutMs: number; conversationId?: string }) => Promise<{ tabId: string } | null>
}

export async function captureVisualProof(input: ProofBrowser & {
  workspaceId: string; conversationId: string; owner: string; url: string; signal: AbortSignal
}): Promise<{ dataBase64: string; url: string; capturedAt: string } | null> {
  if (input.signal.aborted || !isVisualProofLocalUrl(input.url)) return null
  let tabId: string | null = null, generation = 0
  const unsubscribe = input.tabEvents(event => {
    if (event.tabId === tabId) generation++
  })
  const readPage = async () => {
    const result = await input.agent({ workspaceId: input.workspaceId, owner: input.owner, action: "list" })
    const tabs = result.ok && Array.isArray(result.result?.tabs) ? result.result.tabs as { tabId: string; url: string }[] : []
    return tabs.find(tab => tab.tabId === tabId)?.url ?? null
  }
  try {
    tabId = (await input.open(input.url, { signal: input.signal, timeoutMs: 10_000, conversationId: input.conversationId }))?.tabId ?? null
    if (!tabId || input.signal.aborted) return null
    const epoch = generation
    const before = await readPage()
    if (before !== input.url || input.signal.aborted || generation !== epoch) return null
    const identity = buildCodevalancheNativeAnnotationSessionKey({ tabId, url: before })
    const readContent = async () => {
      const snapshot = await input.agent({ workspaceId: input.workspaceId, owner: input.owner, action: "snapshot", tabId: tabId!, expectedUrl: before })
      if (!snapshot.ok || snapshot.result?.url !== before || typeof snapshot.result.text !== "string") return null
      return JSON.stringify([snapshot.result.title, snapshot.result.text, snapshot.result.elements])
    }
    const content = await readContent()
    if (content === null || input.signal.aborted || generation !== epoch) return null
    const result = await input.agent({ workspaceId: input.workspaceId, owner: input.owner, action: "screenshot", tabId, expectedUrl: before })
    const after = await readPage()
    const contentAfter = await readContent()
    // Exact URL is checked in addition to the inspector identity: no truncation or
    // sanitization can make two URLs interchangeable. Events also catch same-URL reloads.
    if (!result.ok || content !== contentAfter || input.signal.aborted || generation !== epoch || before !== after || !after ||
      identity !== buildCodevalancheNativeAnnotationSessionKey({ tabId, url: after }) ||
      !result.screenshot || result.screenshot.mimeType !== "image/png" ||
      typeof result.screenshot.dataBase64 !== "string" || result.screenshot.dataBase64.length > 2_097_152 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(result.screenshot.dataBase64)) return null
    const bytes = Uint8Array.from(atob(result.screenshot.dataBase64), character => character.charCodeAt(0))
    await requireCodevalancheStudioBrowserScreenshotBlob(new Blob([bytes], { type: "image/png" }))
    if (input.signal.aborted || generation !== epoch) return null
    return { dataBase64: result.screenshot.dataBase64, url: before, capturedAt: new Date().toISOString() }
  } catch { return null } finally { unsubscribe() }
}
