/** One admission rule for the live Send button and the live Enter path. */
export function canQueueAgentChatFollowUp(input: {
  hasWorkspace: boolean
  isRunning: boolean
  promptText: string
  readOnlyReason: string | null | undefined
  hasUploadingAttachments: boolean
  blockingNotice: string | null | undefined
}): boolean {
  return input.hasWorkspace && input.isRunning && !input.readOnlyReason
    && Boolean(input.promptText.trim()) && !input.hasUploadingAttachments && !input.blockingNotice
}
