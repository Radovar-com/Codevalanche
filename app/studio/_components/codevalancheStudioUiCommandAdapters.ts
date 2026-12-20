import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioCopyableAnswer } from "./codevalancheStudioCopyableAnswer"
import type {
  CodevalancheStudioUiCommandHostKind,
  CodevalancheStudioUiCommandHostRequest,
} from "./codevalancheStudioUiCommandHosts"

/**
 * QSV-04. The adapters for the UI commands that have a real owner to act through. Each adapter is a
 * PREDICATE and a HANDLER that read the same context, so a menu row can never be enabled for an
 * action that is not there (and the other way round):
 *
 * - none of them sends a prompt, starts a run, or speaks to the native CLI;
 * - none takes arguments (the composer refuses `/rename new title` before it gets here);
 * - none mutates anything by itself: they open the owner's own surface (Settings, the chat search,
 *   a rename dialog, an archive confirmation) or copy text the transcript already shows. Saving a
 *   name, confirming an archive and every install/enable/connect stay explicit actions of that owner;
 * - the context is captured when the command is invoked, so a conversation switched afterwards is
 *   never the one that gets changed.
 */
export type CodevalancheStudioUiCommandAdapterTarget = "plugins" | "voice" | "copy" | "history" | "rename" | "archive" | "export"

/**
 * The adapters the composer has switched on. A command is listed here exactly when its decision says
 * `adapter` (tests/codevalanche-studio-ui-command-decisions.test.mts holds the two together), so a
 * row can never be counted implemented without code, nor ship code that the decisions still call pending.
 */
export const CODEVALANCHE_STUDIO_ENABLED_UI_COMMAND_ADAPTERS: readonly CodevalancheStudioUiCommandAdapterTarget[] = ["plugins", "voice", "copy", "export"]

export function isCodevalancheStudioUiCommandAdapterTarget(target: string): target is CodevalancheStudioUiCommandAdapterTarget {
  return (CODEVALANCHE_STUDIO_ENABLED_UI_COMMAND_ADAPTERS as readonly string[]).includes(target)
}

export type CodevalancheStudioUiCommandAdapterContext = {
  /** The saved conversation the command belongs to; null in a draft (nothing to rename or archive yet). */
  readonly conversation: { readonly workspaceId: string; readonly conversationId: string } | null
  /** The last finished answer, by the transcript's own rule. Read lazily: only `/copy` needs it. */
  readonly getCopyableAnswer: () => CodevalancheStudioCopyableAnswer | null
  readonly hasHost: (kind: CodevalancheStudioUiCommandHostKind) => boolean
  readonly requestHost: (request: CodevalancheStudioUiCommandHostRequest) => boolean
  /** The transcript's own copy path; resolves false when the clipboard refused. */
  readonly copyMessage: (messageId: string, text: string) => boolean | void | Promise<boolean | void>
  readonly openSettings: (section: "plugins" | "voice") => void
  /** f51: the conversation menu's own export (a download); resolves null when done, else the sentence it showed. */
  readonly exportConversation: (workspaceId: string, conversationId: string) => Promise<string | null>
}

/** The sentence for an adapter command that cannot run now, null when it can. */
export function resolveCodevalancheStudioUiCommandAdapterReason(
  target: CodevalancheStudioUiCommandAdapterTarget,
  context: CodevalancheStudioUiCommandAdapterContext,
): string | null {
  switch (target) {
    case "plugins":
    case "voice":
      return null
    case "copy":
      return context.getCopyableAnswer() ? null : studioT("studio.composer.uiCommandNothingToCopy")
    case "history":
      return context.hasHost("history") ? null : studioT("studio.composer.uiCommandHistoryClosed")
    case "export":
      return context.conversation ? null : studioT("studio.composer.uiCommandNeedsSavedChat")
    case "rename":
    case "archive":
      if (!context.conversation) return studioT("studio.composer.uiCommandNeedsSavedChat")
      return context.hasHost(target) ? null : studioT("studio.composer.uiCommandChatNotListed")
  }
}

/**
 * Runs the adapter once for the context captured by the caller. True means it did its one effect;
 * anything else is the sentence for why nothing was done, never a silent refusal.
 */
export async function runCodevalancheStudioUiCommandAdapter(
  target: CodevalancheStudioUiCommandAdapterTarget,
  context: CodevalancheStudioUiCommandAdapterContext,
): Promise<true | string> {
  const unavailable = resolveCodevalancheStudioUiCommandAdapterReason(target, context)
  if (unavailable !== null) return unavailable
  switch (target) {
    case "plugins":
    case "voice":
      context.openSettings(target)
      return true
    case "copy": {
      const answer = context.getCopyableAnswer()
      if (!answer) return studioT("studio.composer.uiCommandNothingToCopy")
      return (await context.copyMessage(answer.id, answer.text)) === false ? studioT("studio.composer.uiCommandCopyRefused") : true
    }
    case "history":
      // The owner is asked once; one that declined (it unmounted between the check and the request) is the same sentence as none.
      return context.requestHost({ kind: "history" }) ? true : studioT("studio.composer.uiCommandHistoryClosed")
    case "export": {
      // f51: the conversation menu's own export, for the conversation captured when the command ran.
      const conversation = context.conversation
      if (!conversation) return studioT("studio.composer.uiCommandNeedsSavedChat")
      return (await context.exportConversation(conversation.workspaceId, conversation.conversationId)) ?? true
    }
    case "rename":
    case "archive": {
      const conversation = context.conversation
      if (!conversation) return studioT("studio.composer.uiCommandNeedsSavedChat")
      return context.requestHost({ kind: target, workspaceId: conversation.workspaceId, conversationId: conversation.conversationId })
        ? true : studioT("studio.composer.uiCommandChatNotListed")
    }
  }
}

/**
 * One invocation at a time per command: Enter pressed twice, or Enter after a menu pick, while the
 * first is still being handled, joins it instead of running the adapter again.
 */
export function createCodevalancheStudioUiCommandOnce() {
  const running = new Map<string, Promise<true | string>>()
  return (key: string, work: () => Promise<true | string>): Promise<true | string> => {
    const existing = running.get(key)
    if (existing) return existing
    const started: Promise<true | string> = work().finally(() => { if (running.get(key) === started) running.delete(key) })
    running.set(key, started)
    return started
  }
}
