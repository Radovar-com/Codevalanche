/** Server entry for automations. */
export { createAutomationDefinitionCache } from "../codevalancheDesktopAutomationDefinitionCache.ts"
export { nativeDefinitionEntriesUpdater, pruneDeletedNativeDefinitionEntries } from "../codevalancheDesktopAutomationNativeDefinitionRetention.ts"
export type { CodevalancheDesktopAutomationNativeDefinitionRecord } from "../codevalancheDesktopAutomationNativeDefinitionRetention.ts"
export { pruneAutomationOccurrenceNotes, recordAutomationOccurrenceNote } from "../codevalancheDesktopAutomationOccurrenceNotes.ts"
export { withAutomationWorkspaceBarrier } from "../codevalancheDesktopAutomationWorkspaceBarrier.ts"
