import { canSteerWithAttachments } from "./containers/agentChatFollowUpSubmitPlan.ts"
import {
  resolveCodevalancheComposerAlternateFollowUpBehavior,
  type CodevalancheComposerFollowUpCapability,
} from "../../../lib/ai/codevalancheComposerFollowUpContract.ts"
import {
  formatCodevalancheKeyboardShortcutById,
  resolveCodevalancheKeyboardPlatform,
  type CodevalancheKeyboardPlatform,
} from "../../../lib/ui/keyboard-shortcuts.ts"

type Translate = (key: "studio.composer.placeholderWhileRunning" | "studio.composer.placeholderWhileQueued" | "studio.composer.followUpAlternateQueueHint" | "studio.composer.followUpAlternateSteerHint", values?: Readonly<Record<string, string | number>>) => string

/**
 * What the empty box says while the agent works: where Enter sends the
 * message, and -- when the message can also go the other way -- the key that
 * does it (drumul zilei, 28 Nov 2026: Steer or Queue for one message used to
 * be four clicks in Settings). The key is read from the shortcut registry, so
 * it prints Ctrl+Enter on Windows and the Mac's own chord there.
 */
export function buildCodevalancheStudioComposerRunningPlaceholder(input: {
  capability: Pick<CodevalancheComposerFollowUpCapability, "effectiveBehavior" | "steerSupported"> | null | undefined
  t: Translate
  platform?: CodevalancheKeyboardPlatform
  files?: readonly { status: string }[]
  harnessId?: string | null
}): string {
  // Match the submit plan: the words and their attached files have one destination.
  if (input.files?.some(file => file.status !== "error") && !canSteerWithAttachments(input.harnessId))
    return input.t("studio.composer.placeholderWhileQueued")
  const base = input.t(input.capability?.effectiveBehavior === "steer"
    ? "studio.composer.placeholderWhileRunning"
    : "studio.composer.placeholderWhileQueued")
  const alternate = resolveCodevalancheComposerAlternateFollowUpBehavior(input.capability)
  if (!alternate) return base
  const platform = input.platform ?? resolveCodevalancheKeyboardPlatform(typeof navigator === "undefined" ? null : navigator)
  const shortcut = formatCodevalancheKeyboardShortcutById("composer-send-alternate", platform)
  if (!shortcut) return base
  const hint = input.t(alternate === "queue" ? "studio.composer.followUpAlternateQueueHint" : "studio.composer.followUpAlternateSteerHint", { shortcut })
  return `${base} ${hint}`
}
