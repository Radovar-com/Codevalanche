import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetch, codevalancheRouteFetchWithin } from "../../client-runtime/codevalancheRouteRequest.ts"
import {
  codevalancheExportWorkspaceConversationRequest,
  codevalancheImportWorkspaceConversationRequest,
  codevalanchePreviewWorkspaceConversationImportRequest,
} from "../../generated/contracts/workspace-routes/index.ts"

export type TransferPreview = {
  title: string
  total: number
  pending: number
  willCreateConversation: boolean
  messages: Array<{ role: "user" | "assistant"; title: string; body: string; createdAt: string }>
}

export type TransferResult = {
  conversationId: string
  total: number
  pending: number
  imported: number
  createdConversation: boolean
}

export type PreparedConversationTransfer = {
  preview: TransferPreview
  commit: () => Promise<TransferResult>
}

const MAX_FILE_BYTES = 8 * 1024 * 1024
const fetchConversationRead = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)

export function createConversationTransfer(fetchLocal?: typeof fetch) {
  async function request(path: string, init: RequestInit, defaultFetch: typeof fetch = codevalancheRouteFetch) {
    const response = await (fetchLocal ?? defaultFetch)(path, { ...init, cache: "no-store", credentials: "same-origin" })
    if (!response.ok) {
      const failure: { errorCode?: string } | null = await response.json().catch(() => null)
      const code = failure?.errorCode
      throw new Error(code === "conversation_transfer_active" || code === "conversation_transfer_unrepresentable"
        ? code
        : "conversation_transfer_failed")
    }
    return response
  }

  return {
    async exportFile(workspaceId: string, conversationId: string): Promise<Blob> {
      const { path, method } = codevalancheExportWorkspaceConversationRequest(workspaceId, conversationId)
      const response = await request(path, { method }, fetchConversationRead)
      return response.blob()
    },
    async preview(workspaceId: string, file: File): Promise<PreparedConversationTransfer> {
      if (file.size > MAX_FILE_BYTES) throw new Error("conversation_transfer_file_too_large")
      const previewRequest = codevalanchePreviewWorkspaceConversationImportRequest(workspaceId)
      const init = {
        headers: { "Content-Type": "application/json" },
        body: await file.text(),
      }
      const response = await request(previewRequest.path, { ...init, method: previewRequest.method }, fetchConversationRead)
      const preview: TransferPreview = await response.json()
      return {
        preview,
        async commit() {
          const { path, method } = codevalancheImportWorkspaceConversationRequest(workspaceId)
          const imported = await request(path, { ...init, method })
          return imported.json()
        },
      }
    },
  }
}
