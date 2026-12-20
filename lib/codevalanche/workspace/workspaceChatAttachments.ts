import { getCodevalancheWorkspace } from "./workspaceStore.ts"
import {
  collectExpiredCodevalancheWorkspaceChatAttachmentsWithWorkspaceResolver,
  createCodevalancheWorkspaceChatAttachmentWithWorkspaceResolver,
  resolveCodevalancheWorkspaceChatAttachmentsForRunWithWorkspaceResolver,
} from "./workspaceChatAttachmentsCore.ts"

export {
  assertCodevalancheWorkspaceChatAttachmentIntegrity,
  CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_DOCX_MAX_EXPANDED_XML_BYTES,
  CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_DOCX_MAX_TEXT_BYTES,
  CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_BYTES,
  CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MAX_COUNT,
  CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MIME_EXTENSIONS,
  CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_MIME_TYPES,
  CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_PART_MAX_BASE64_CHARS,
  CODEVALANCHE_WORKSPACE_CHAT_ATTACHMENT_REQUEST_MAX_BASE64_CHARS,
  CodevalancheWorkspaceChatAttachmentError,
  CodevalancheWorkspaceChatAttachmentSchema,
  CodevalancheWorkspaceChatAttachmentUploadRequestSchema,
  readCodevalancheWorkspaceChatAttachmentSummariesForNativeRun,
  resolveCodevalancheWorkspaceChatAttachmentBytesForNativeRun,
} from "./workspaceChatAttachmentsCore.ts"
export type {
  CodevalancheWorkspaceChatAttachment,
  CodevalancheWorkspaceChatAttachmentErrorCode,
  CodevalancheWorkspaceChatAttachmentSummary,
  CodevalancheWorkspaceChatAttachmentUploadRequest,
} from "./workspaceChatAttachmentsCore.ts"

type WithoutWorkspaceResolver<T> = T extends { resolveWorkspace: unknown }
  ? Omit<T, "resolveWorkspace">
  : never

export async function createCodevalancheWorkspaceChatAttachment(
  input: WithoutWorkspaceResolver<
    Parameters<typeof createCodevalancheWorkspaceChatAttachmentWithWorkspaceResolver>[0]
  >,
) {
  return createCodevalancheWorkspaceChatAttachmentWithWorkspaceResolver({
    ...input,
    resolveWorkspace: getCodevalancheWorkspace,
  })
}

export async function resolveCodevalancheWorkspaceChatAttachmentsForRun(
  input: WithoutWorkspaceResolver<
    Parameters<typeof resolveCodevalancheWorkspaceChatAttachmentsForRunWithWorkspaceResolver>[0]
  >,
) {
  return resolveCodevalancheWorkspaceChatAttachmentsForRunWithWorkspaceResolver({
    ...input,
    resolveWorkspace: getCodevalancheWorkspace,
  })
}

export async function collectExpiredCodevalancheWorkspaceChatAttachments(
  input: WithoutWorkspaceResolver<
    Parameters<typeof collectExpiredCodevalancheWorkspaceChatAttachmentsWithWorkspaceResolver>[0]
  >,
) {
  return collectExpiredCodevalancheWorkspaceChatAttachmentsWithWorkspaceResolver({
    ...input,
    resolveWorkspace: getCodevalancheWorkspace,
  })
}
