import type { CodevalancheStudioShellProps } from "../../app/studio/_components/codevalancheStudioShellProps.ts"

/** Final companion reply: bridgeId is populated only by the bound bridge. */
export type BrowserRemoteStudioBootstrapReply = {
  ok: true
  version: 1
  shellProps: CodevalancheStudioShellProps
  pcIdentity: {bridgeId: string; displayName: string; tenantId: string; userId: string}
  revision: string
}
