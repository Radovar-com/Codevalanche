/** What the composer and the transcript gained with the merged interface (1.1.92.2), for the fixtures that name every module.
 *  The text rules run for real; the views have their own mounted tests and show nothing here. */
const REAL = {
  "../../../lib/codevalanche/redaction/secretShapes.ts": "lib/codevalanche/redaction/secretShapes.ts",
  "./composerSecretText.ts": "app/studio/_components/composerSecretText.ts",
  "./useComposerSecretWarning": "app/studio/_components/useComposerSecretWarning.tsx",
  // Arcade is off here, as for every new profile: its light slots run for real, its lazy card is never asked for.
  "@/lib/localization/arcade/names.ts": "lib/localization/arcade/names.ts",
  "./CodevalancheArcadeMessageSlot": "app/studio/_components/CodevalancheArcadeMessageSlot.tsx",
  "./codevalancheArcadeTranscriptContext.ts": "app/studio/_components/codevalancheArcadeTranscriptContext.ts",
  "./CodevalancheArcadeComposerSlot": "app/studio/_components/CodevalancheArcadeComposerSlot.tsx",
  "./CodevalancheArcadeSlot": "app/studio/_components/CodevalancheArcadeSlot.tsx",
  "../codevalancheArcadeGameSender.ts": "app/studio/_components/codevalancheArcadeGameSender.ts",
  "./useComposerTextInsertion": "app/studio/_components/useComposerTextInsertion.ts",
  "./SuggestedPromptContext": "app/studio/_components/SuggestedPromptContext.ts",
  "./useCodevalancheCoordinatorVoiceSend.ts": "app/studio/_components/useCodevalancheCoordinatorVoiceSend.ts",
  "@/app/studio/_components/codevalancheStudioComposerReferences": "app/studio/_components/codevalancheStudioComposerReferences.ts",
}

export async function addMergedComposerModules(modules: Record<string, string>, compile: (file: string) => Promise<string>) {
  for (const [id, file] of Object.entries(REAL)) modules[id] ??= await compile(file)
  modules["./codevalancheStudioComposerQuoteModel.ts"] ??= "module.exports = require('@/app/studio/_components/codevalancheStudioComposerQuoteModel');"
  modules["./codevalancheStudioComposerReferenceModel.ts"] ??= "module.exports = require('@/app/studio/_components/codevalancheStudioComposerReferenceModel');"
  modules["./ClaudeResumeChoices"] ??= "exports.ClaudeResumeChoices = () => null;"
  modules["./CustodyPrompt"] ??= "exports.CustodyPrompt = () => null;"
  modules["./StudioActionError"] ??= "exports.StudioActionError = ({ message }) => message ?? null;"
  modules["./CodevalancheSubagentGroupRow"] ??= "exports.SubagentGroupRow = () => null; exports.AgentDot = () => null; exports.useSubagentGroups = () => [];"
  modules["./CodevalancheStudioChatAwayLine"] ??= "exports.CodevalancheStudioChatAwayLine = () => null;"
  modules["./CodevalancheStudioAgentActivityLedger"] ??= "exports.AgentActivityLedger = () => null;"
  modules["./CodevalancheResponseTimeline"] ??= "exports.CodevalancheResponseTimeline = () => null;"
  modules["./CodevalancheStudioLiveTurnImages"] ??= "exports.CodevalancheStudioLiveTurnImages = () => null; exports.presentLiveGeneratedImage = image => image;"
  modules["@/components/ui/clamped-message"] ??= "exports.ClampedMessage = ({ children }) => children;"
}
