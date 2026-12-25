"use client"

import { useState } from "react"
import { isDraftWorkspaceConversationId } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"
import { downloadConversationTransfer } from "./CodevalancheConversationTransfer"
import { CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT } from "./codevalancheStudioNavigationEvents"
import { resolveCodevalancheStudioUiCommandLimit } from "./codevalancheStudioUiCommandDecisions"
import { resolveCodevalancheStudioCopyableAnswer } from "./codevalancheStudioCopyableAnswer"
import { resolveCodevalancheStudioTypedModelOption } from "./codevalancheStudioSlashCommands"
import {
  createCodevalancheStudioUiCommandOnce, isCodevalancheStudioUiCommandAdapterTarget,
  resolveCodevalancheStudioUiCommandAdapterReason, runCodevalancheStudioUiCommandAdapter,
  type CodevalancheStudioUiCommandAdapterContext,
} from "./codevalancheStudioUiCommandAdapters"

/** What the chat panel hands over: its props and the render values the commands read. */
export type CodevalancheStudioHarnessUiCommandsInput = {
  readonly input: CodevalancheStudioChatPanelProps
  readonly composerFormRef: { readonly current: HTMLFormElement | null }
  readonly currentCommandBindingRef: { readonly current: string }
  readonly commandBinding: string
  readonly visibleConversationTurns: Parameters<typeof resolveCodevalancheStudioCopyableAnswer>[0]
  readonly studioTranslator: Parameters<typeof resolveCodevalancheStudioCopyableAnswer>[1]
  readonly fastModeAvailability: { readonly available: boolean }
  readonly fastModeBindingKey: string | null
  readonly fastModeEnabled: boolean
  readonly selectedChatModelEffortLevels: readonly string[]
}

/**
 * The composer's UI slash commands (/model, /effort, /fast, /diff, adapters):
 * why one is unavailable, and running it. Moved out of the chat panel as it
 * was, recreated on every render exactly as before (Astra 104 size cap).
 */
export function useCodevalancheStudioHarnessUiCommands({
  input, composerFormRef, currentCommandBindingRef, commandBinding, visibleConversationTurns, studioTranslator,
  fastModeAvailability, fastModeBindingKey, fastModeEnabled, selectedChatModelEffortLevels,
}: CodevalancheStudioHarnessUiCommandsInput) {
  // QSV-04: what the adapters of the UI commands act through (codevalancheStudioUiCommandAdapters.ts).
  const [uiCommandOnce] = useState(createCodevalancheStudioUiCommandOnce)
  const uiCommandContext: CodevalancheStudioUiCommandAdapterContext = {
    conversation: input.selectedWorkspace && !isDraftWorkspaceConversationId(input.conversationId)
      ? { workspaceId: input.selectedWorkspace.id, conversationId: input.conversationId } : null,
    // The last finished answer by the transcript rule, copied through the transcript own path (clipboard refusal included).
    getCopyableAnswer: () => resolveCodevalancheStudioCopyableAnswer(visibleConversationTurns, studioTranslator),
    copyMessage: (messageId, text) => input.onCopyChatMessage(messageId, text),
    hasHost: () => false, requestHost: () => false,
    openSettings: (section) => window.dispatchEvent(new CustomEvent(CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT, { detail: { section } })),
    exportConversation: (workspaceId, conversationId) => downloadConversationTransfer(workspaceId, conversationId),
  }
  function harnessCommandButton(target: string) {
    const id = target === "permissions" ? "codevalanche-native-permission-picker"
      : target === "effort" ? "codevalanche-effort-picker"
        : target === "cwd" || target === "worktree" ? "codevalanche-composer-environment-picker" : null
    return id ? composerFormRef.current?.querySelector<HTMLButtonElement>(`button[data-testid="${id}"]`) ?? null : null
  }
  function harnessUiCommandDisabledReason(target: string): string | null {
    if (!input.selectedWorkspace) return studioT("studio.composer.selectProjectForCommand")
    if (target === "model") return input.chatModelsStatus === "loading" ? studioT("studio.composer.modelsLoading") : null
    if (target === "permissions" || target === "effort" || target === "cwd" || target === "worktree") {
      const button = harnessCommandButton(target)
      return button && !button.disabled ? null : studioT("studio.composer.controlUnavailable")
    }
    if (target === "fast") return fastModeAvailability.available && fastModeBindingKey && input.chatModelsStatus !== "loading" && harnessCommandButton("effort")?.disabled === false ? null : studioT("studio.composer.fastUnavailable")
    if (target === "diff") return input.runningReviewCompare || input.latestReviewCompare ? null : studioT("studio.composer.noChangesToReview")
    if (target === "new-task") return input.isSubmittingPrompt ? studioT("studio.composer.waitForSubmission") : null
    if (target === "settings") return null
    // QSV-04: an adapter speaks for itself; a command without one says what is missing, not just "unavailable in this view".
    if (isCodevalancheStudioUiCommandAdapterTarget(target)) return resolveCodevalancheStudioUiCommandAdapterReason(target, uiCommandContext)
    return resolveCodevalancheStudioUiCommandLimit(target) ?? studioT("studio.composer.commandUnavailableInView")
  }
  async function invokeHarnessUiCommand(target: string, args = ""): Promise<boolean | string> {
    if (currentCommandBindingRef.current !== commandBinding || harnessUiCommandDisabledReason(target)) return false
    // Claude Code's /model, /effort and /fast take a value: it drives Codevalanche's own control, else the control opens (R3 D6c).
    const typedModel = target === "model" && args ? resolveCodevalancheStudioTypedModelOption(args, input.orderedChatModelOptions, input.selectedChatModel) : null
    const typedEffort = target === "effort" && args ? selectedChatModelEffortLevels.find((level) => level.toLowerCase() === args.toLowerCase()) : undefined
    if (typedModel) input.onSelectChatModelId(typedModel.id)
    else if (typedEffort) input.onSelectChatModelIntelligence(typedEffort)
    else if (target === "model") input.onSetChatModelPickerOpen(true)
    else if (target === "permissions" || target === "effort" || target === "cwd" || target === "worktree") harnessCommandButton(target)?.click()
    else if (target === "fast") {
      if (/^(on|off)$/iu.test(args) && /^on$/iu.test(args) === fastModeEnabled) return true
      // One declared speed is the pill; several are a list, where /fast picks Fast or goes back to Standard.
      const speedSelector = `button[data-testid="codevalanche-fast-mode-toggle"],button[data-fast-command="${fastModeEnabled ? "off" : "on"}"]`
      if (!composerFormRef.current?.querySelector(speedSelector)) {
        harnessCommandButton("effort")?.click()
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
      }
      if (currentCommandBindingRef.current !== commandBinding) return false
      const toggle = composerFormRef.current?.querySelector<HTMLButtonElement>(speedSelector)
      if (!toggle || toggle.disabled) return false
      toggle.click()
    } else if (target === "diff") input.onReviewRunningChanges()
    else if (target === "new-task" && input.selectedWorkspace) await input.onCreateConversationInWorkspace(input.selectedWorkspace.id)
    else if (target === "settings") window.dispatchEvent(new CustomEvent(CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT))
    else if (isCodevalancheStudioUiCommandAdapterTarget(target)) {
      const context = uiCommandContext // captured now: a conversation switched afterwards is never the one that changes
      const outcome = await uiCommandOnce(`${commandBinding}\u0000${target}`, () => runCodevalancheStudioUiCommandAdapter(target, context))
      return currentCommandBindingRef.current === commandBinding && outcome // true, or the sentence for why nothing was done
    } else return false
    return true
  }
  return { harnessUiCommandDisabledReason, invokeHarnessUiCommand }
}
