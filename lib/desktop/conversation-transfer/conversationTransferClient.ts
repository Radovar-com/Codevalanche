import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetch, codevalancheRouteFetchWithin } from "../../client-runtime/codevalancheRouteRequest.ts"
import {
  codevalancheExportWorkspaceConversationRequest,
  codevalancheImportWorkspaceConversationRequest,
  codevalanchePreviewWorkspaceConversationImportRequest,
} from "../../generated/contracts/workspace-routes/index.ts"

import { readTransferFile, transferStatus, readTransferPreview, readTransferResult, transferFailure, transferFileBytes,
  type TransferPreview, type TransferResult } from "../../generated/contracts/workspace-routes/transfer-replies.ts"
export type { TransferPreview, TransferResult }

export type PreparedConversationTransfer = {
  preview: TransferPreview
  commit: () => Promise<TransferResult>
}

const fetchConversationRead = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)

export function createConversationTransfer(fetchLocal?: typeof fetch) {
  async function request(operation: keyof typeof transferStatus, path: string, init: RequestInit, defaultFetch: typeof fetch = codevalancheRouteFetch) {
    const response = await (fetchLocal ?? defaultFetch)(path, { ...init, cache: "no-store", credentials: "same-origin" })
    if (!response.ok || (response.status !== undefined && response.status !== transferStatus[operation])) {
      throw transferFailure(await response.json().catch(() => null))
    }
    return response
  }

  return {
    async exportFile(workspaceId: string, conversationId: string): Promise<Blob> {
      const { path, method } = codevalancheExportWorkspaceConversationRequest(workspaceId, conversationId)
      const response = await request("export", path, { method }, fetchConversationRead)
      return readTransferFile(await response.blob())
    },
    async preview(workspaceId: string, file: File): Promise<PreparedConversationTransfer> {
      if (file.size > transferFileBytes) throw new Error("conversation_transfer_file_too_large")
      const previewRequest = codevalanchePreviewWorkspaceConversationImportRequest(workspaceId)
      const init = {
        headers: { "Content-Type": "application/json" },
        body: await file.text(),
      }
      const response = await request("preview", previewRequest.path, { ...init, method: previewRequest.method }, fetchConversationRead)
      const preview = readTransferPreview(await response.json())
      const { incomplete, total, pending } = preview
      return {
        preview,
        async commit() {
          if (incomplete) throw transferFailure(null)
          const { path, method } = codevalancheImportWorkspaceConversationRequest(workspaceId)
          const imported = await request("import", path, { ...init, method })
          return readTransferResult(await imported.json(), total, pending)
        },
      }
    },
  }
}
