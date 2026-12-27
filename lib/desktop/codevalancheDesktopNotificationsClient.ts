/**
 * Codevalanche Desktop Notifications Client
 *
 * Renderer-side client for Electron main's notification authority. The
 * renderer supplies event identity and may play completion audio only when
 * the trusted host authorizes it in the IPC result.
 *
 * Delivery is best-effort and must never interrupt or fail an agent run.
 */

import type { CodevalancheNotificationEvent } from "./codevalancheDesktopNotifications.ts"
import { desktopAppearanceUnavailable, readDesktopNotification } from "./codevalancheDesktopAppearanceContract.ts"
import type { DesktopHostArgs } from "../generated/contracts/desktop-host/index.ts"

type NotificationRequest = DesktopHostArgs<"notifications_publish">["request"]

type CodevalancheDesktopNotificationGlobalLike = {
  codevalancheDesktop?: {
    notifications?: {
      publish?: (request: NotificationRequest) => Promise<unknown>
    }
  }
}

type CodevalancheConversationChangeDetail = {
  completedRun?: {
    workspaceId: string
    conversationId: string
    runId: string
  }
}

/** Unread state changes even when a related agent is still working. */
export function signalCodevalancheConversationChange(detail?: CodevalancheConversationChangeDetail) {
  if (typeof window === "undefined") return
  window.dispatchEvent(
    detail
      ? new CustomEvent("codevalanche-conversations-changed", { detail })
      : new Event("codevalanche-conversations-changed"),
  )
}

/** Call after saving settings so the next notification uses fresh preferences. */
export function invalidateCodevalancheDesktopNotificationSettingsCache(): void {
  // Electron main reads Settings on every event. Kept as a compatibility hook
  // for settings-save callers while older renderer bundles are retired.
}

/**
 * Notifies the user about an agent event according to their persisted
 * notification settings. The optional workspace name is only ever included
 * when the user disabled "Hide sensitive details" — prompts, paths, commands,
 * diffs, and terminal output are never accepted here by design.
 */
export async function notifyCodevalancheDesktopEvent(input: {
  event: CodevalancheNotificationEvent
  eventId: string
  providerTaskId: string
  workspaceId: string
  conversationId: string
  workspaceName?: string
  approvalId?: string
}) {
  if (input.event === "finished" || input.event === "failure") {
    const completedRun = input.event === "finished" && input.workspaceId && input.conversationId
      && input.providerTaskId && !input.providerTaskId.startsWith("work-result:")
      ? { workspaceId: input.workspaceId, conversationId: input.conversationId, runId: input.providerTaskId }
      : undefined
    signalCodevalancheConversationChange(completedRun ? { completedRun } : undefined)
  }
  const bridge = (globalThis as CodevalancheDesktopNotificationGlobalLike).codevalancheDesktop?.notifications?.publish
  if (typeof bridge !== "function") return desktopAppearanceUnavailable
  const request: NotificationRequest = {
    event: input.event,
    eventId: input.eventId,
    providerTaskId: input.providerTaskId,
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    workspaceName: input.workspaceName || "",
    ...(input.approvalId ? { approvalId: input.approvalId } : {}),
  }
  // Native notification support is best-effort and must never break a run:
  // a refused or interrupted publish is an undelivered notification, with no sound.
  const result = await Promise.resolve().then(() => bridge(request)).then(readDesktopNotification).catch(() => desktopAppearanceUnavailable)
  if (result.ok && result.playSound) playCodevalancheDesktopNotificationSound()
  return result
}

function playCodevalancheDesktopNotificationSound(): void {
  try {
    const AudioContextCtor =
      window.AudioContext ||
      (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AudioContextCtor) return
    const audioContext = new AudioContextCtor()
    const oscillator = audioContext.createOscillator()
    const gain = audioContext.createGain()
    oscillator.type = "sine"
    oscillator.frequency.value = 880
    gain.gain.setValueAtTime(0.0001, audioContext.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.06, audioContext.currentTime + 0.02)
    gain.gain.exponentialRampToValueAtTime(0.0001, audioContext.currentTime + 0.35)
    oscillator.connect(gain)
    gain.connect(audioContext.destination)
    oscillator.start()
    oscillator.stop(audioContext.currentTime + 0.4)
    oscillator.onended = () => {
      void audioContext.close()
    }
  } catch {
    // Audio is optional; ignore environments without Web Audio support.
  }
}
