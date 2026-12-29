"use client"

import { notifyCodevalancheDesktopEvent } from "@/lib/desktop/codevalancheDesktopNotificationsClient"
import { queueRunningWorkCompletion, notifyRunningWorkFailure } from "../runningWorkCompletions.ts"
import { readChatMessageCopyText, readChatPersonCopyText } from "../chatMessageMarkdown.ts"
import { useEffect, useRef } from "react"

export function useAgentChatApprovalNotification(
  projection: { runId?: string | null; pendingApproval?: { approvalId: string } | null; pendingRemoteApproval?: { approvalId: string } | null } | null | undefined,
  workspace: { id: string; name: string },
  conversationId: string,
) {
  const lastApprovalNotificationKeyRef = useRef<string | null>(null)
  const runId = projection?.runId
  const approvalId = projection?.pendingApproval?.approvalId || projection?.pendingRemoteApproval?.approvalId
  const { id: workspaceId, name: workspaceName } = workspace
  useEffect(() => {
    const approvalKey = approvalId ? `codevalanche-approval:${approvalId}` : null
    if (!approvalKey || lastApprovalNotificationKeyRef.current === approvalKey) {
      lastApprovalNotificationKeyRef.current = approvalKey
      return
    }
    lastApprovalNotificationKeyRef.current = approvalKey
    void notifyCodevalancheDesktopEvent({
      event: "approval",
      eventId: approvalKey,
      soundStillRelevant: () => lastApprovalNotificationKeyRef.current === approvalKey,
      providerTaskId: runId || approvalKey,
      workspaceId,
      conversationId,
      workspaceName,
      approvalId,
    })
  }, [approvalId, conversationId, runId, workspaceId, workspaceName])
}

export async function notifyCodevalancheDesktopRunCompleted(input: {
  workspaceId: string
  conversationId: string
  providerTaskId: string
  workspaceName: string
}) {
  await queueRunningWorkCompletion(input)
}

export async function notifyCodevalancheDesktopRunFailed(input: {
  workspaceId: string
  conversationId: string
  providerTaskId: string
  workspaceName: string
}) {
  await notifyRunningWorkFailure(input)
}

export async function copyTextToClipboard(content: string) {
  if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
    try {
      await navigator.clipboard.writeText(content)
      return true
    } catch {
      // Some local/browser contexts expose clipboard.writeText but block it
      // because of permission or focus policy. Try the user-gesture fallback
      // before surfacing a global error.
    }
  }
  return copyTextWithTextareaFallback(content)
}

export function buildBranchConversationTitle(body: string) {
  const normalized = body.replace(/\s+/g, " ").trim()
  const preview = normalized.length > 72 ? `${normalized.slice(0, 69).replace(/[\uD800-\uDBFF]$/u, "").trimEnd()}...` : normalized
  return preview ? `Branch: ${preview}` : "Branch conversation"
}

export function buildStudioConversationHref(workspaceId: string, conversationId: string) {
  const params = new URLSearchParams({ workspaceId, conversationId })
  return `/studio?${params.toString()}`
}

/** The same address with the conversation it shows, when it names only the project (or nothing). */
export function nameStudioConversationInAddress(address: { pathname: string; search: string }, workspaceId: string, conversationId: string) {
  const params = new URLSearchParams(address.search)
  if (address.pathname !== "/studio" || params.has("conversationId") || (params.get("workspaceId") ?? workspaceId) !== workspaceId) return null
  params.set("workspaceId", workspaceId)
  params.set("conversationId", conversationId)
  return `/studio?${params.toString()}`
}

export { buildAiReviewDecisionKey } from "./agentChatAiReviewDecisions.ts"

function copyTextWithTextareaFallback(content: string) {
  if (typeof document === "undefined" || !document.body) return false
  const activeElement = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const selection = document.getSelection()
  const previousRange = selection && selection.rangeCount > 0
    ? selection.getRangeAt(0).cloneRange()
    : null
  const textarea = document.createElement("textarea")
  textarea.value = content
  textarea.setAttribute("readonly", "")
  textarea.style.position = "fixed"
  textarea.style.left = "-9999px"
  textarea.style.top = "0"
  textarea.style.opacity = "0"
  document.body.appendChild(textarea)
  textarea.focus()
  textarea.select()
  let copied = false
  try {
    copied = document.execCommand("copy")
  } catch {
    copied = false
  } finally {
    document.body.removeChild(textarea)
    if (previousRange && selection) {
      selection.removeAllRanges()
      selection.addRange(previousRange)
    }
    activeElement?.focus()
  }
  return copied
}

/** Only answers carry voice markup and scheduler decisions. A person may quote either literally. */
export function copyChatMessageToClipboard(content: string, role?: "user" | "assistant") {
  return copyTextToClipboard(role === "user" ? readChatPersonCopyText(content) : readChatMessageCopyText(content))
}
