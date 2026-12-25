/**
 * Polish (20 Oct 2026): the conversation's "Updated" tooltip, the plain words
 * under Codevalanche's own slash commands, the Changes pane's pull-request
 * refusals said once and in the reader's language, and the Browser pane's
 * short address placeholder.
 *
 * Kept beside `codevalancheStudioLocaleKeys.ts` rather than inside it, like the
 * panes' words: it is spread into that list as one contiguous block, and its
 * placeholders are declared through it, like every other Studio key.
 */
export const CODEVALANCHE_STUDIO_POLISH_LOCALE_KEYS = [
  "studio.conversation.updatedTitle",
  "studio.slash.local.model",
  "studio.slash.local.permissions",
  "studio.slash.local.effort",
  "studio.slash.local.fast",
  "studio.slash.local.diff",
  "studio.slash.local.new",
  "studio.slash.local.cwd",
  "studio.slash.local.settings",
  "studio.slash.local.compact",
  "studio.git.pr.summary.signedOut",
  "studio.git.pr.summary.noGh",
  "studio.git.pr.summary.noRemote",
  "studio.browser.addressPlaceholderShort",
  // Translations (sol/traduceri-17-limbi)
  "studio.failure.filePath",
  "studio.failure.actionFailed",
  "studio.failure.fileRead",
  "studio.failure.fileAccess",
  "studio.failure.fileMissing",
  "studio.failure.fileExists",
  "studio.failure.fileLarge",
  "studio.failure.fileNotText",
  "studio.failure.fileChanged",
  "studio.failure.agentStopped",
  "studio.failure.connection",
  "studio.failure.retryHint",
  // A server's refusal, a merge method and an unread item in the reader's words.
  "studio.failure.previewUnsupported",
  "studio.failure.previewStopped",
  "studio.failure.otherProject",
  "studio.failure.sessionChanged",
  "studio.failure.appBusy",
  "studio.failure.agentCopyReadOnly",
  "studio.failure.conversationGone",
  "studio.failure.networkFolder",
  "studio.failure.folderReplaced",
  "studio.failure.folderOfOtherProject",
  "studio.failure.folderBusy",
  "studio.failure.missionsNotReady",
  "studio.failure.desktopUnreachable",
  "studio.failure.actionUnsupported",
  "studio.git.watchMergedMerge",
  "studio.git.watchMergedSquash",
  "studio.git.watchMergedRebase",
  "studio.remaining.unreadInLabel",
  "studio.preview.desktop",
  "studio.preview.tablet",
  "studio.preview.mobile",
  "studio.preview.custom",
  "studio.preview.width",
  "studio.preview.height",
  // 8 Nov 2026: a queued message waiting behind a run that failed.
  "studio.queue.paused.previousFailed",
  "studio.queue.waitingSignIn",
] as const

/** The placeholders each of these messages carries, exactly. */
export const CODEVALANCHE_STUDIO_POLISH_PLACEHOLDERS: Readonly<Record<string, readonly string[]>> = {
  "studio.conversation.updatedTitle": ["date"],
}
