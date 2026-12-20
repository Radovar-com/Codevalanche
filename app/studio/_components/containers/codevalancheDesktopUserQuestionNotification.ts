const CODEVALANCHE_DESKTOP_USER_QUESTION_NOTIFICATION_EVENT = "codevalanche:desktop-user-question"

export function emitCodevalancheDesktopUserQuestionNotification(detail: {
  conversationId: string
  workspaceName: string
  runId: string
  requestId: string
}) {
  if (typeof window === "undefined") return
  window.dispatchEvent(new CustomEvent(CODEVALANCHE_DESKTOP_USER_QUESTION_NOTIFICATION_EVENT, { detail }))
}
