import { PAGE_SOURCE_BYTES, PAGE_CONNECT, PAGE_READY, documentText } from "../generated/contracts/page-frame.ts"
import { codevalancheRoutePath } from "../generated/contracts/workspace-routes/index.ts"

/** A published page is handed to one opaque frame and uses the panel's own viewport. */
export const CODEVALANCHE_PAGE_FRAME_ROUTE = codevalancheRoutePath("/api/codevalanche-desktop/page-frame")
export const CODEVALANCHE_PAGE_MAX_SOURCE_BYTES = PAGE_SOURCE_BYTES
export const CODEVALANCHE_PAGE_FRAME_CONNECT = PAGE_CONNECT
export const CODEVALANCHE_PAGE_FRAME_READY = PAGE_READY

export function isCodevalanchePageSource(source: unknown): source is string {
  return typeof source === "string" && source.length <= CODEVALANCHE_PAGE_MAX_SOURCE_BYTES
    && Boolean(source.trim()) && new TextEncoder().encode(source).byteLength <= CODEVALANCHE_PAGE_MAX_SOURCE_BYTES
}

/** Match the fixed native shell byte for byte. Only its authenticated parent's port supplies the document. */
export function buildCodevalanchePageFrameShellDocument(): string {
  return documentText
}
