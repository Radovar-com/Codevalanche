import { type CodevalancheWorkspaceTenantContext } from "./workspaceTenantContext.ts"

export type CodevalancheWorkspaceChatAttachmentWorkspaceResolver = (
  workspaceId: string,
  input: {
    tenantContext?: CodevalancheWorkspaceTenantContext
    allowUnpublished?: boolean
  },
) => Promise<{ id: string; rootDir: string }>
