/**
 * QSV-04. A few slash commands open a surface that another component owns: the chat search dialog,
 * a conversation's rename dialog. These are the requests such an owner is asked to take; the
 * composer's adapters (codevalancheStudioUiCommandAdapters.ts) receive `hasHost` and `requestHost`
 * through their context, so a command whose owner is not there is unavailable (and says so), and a
 * refused request is never reported as done.
 */
export type CodevalancheStudioUiCommandHostRequest =
  | { readonly kind: "history" }
  | { readonly kind: "rename"; readonly workspaceId: string; readonly conversationId: string }
  | { readonly kind: "archive"; readonly workspaceId: string; readonly conversationId: string }

export type CodevalancheStudioUiCommandHostKind = CodevalancheStudioUiCommandHostRequest["kind"]
