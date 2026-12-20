import type { CodevalancheStudioLocaleKey } from "../../localization/codevalancheStudioLocaleKeys.ts"

export const CODEVALANCHE_WORKSPACE_COMPUTER_USE_SESSION_TTL_MS = 10 * 60_000

/**
 * Every line the desktop is allowed to put on the Computer Use card, as keys.
 *
 * The registry stores a key and its parameters, never a sentence. The sentence
 * is chosen at render time from the bundle the person actually reads: this row
 * sits directly under a Romanian question and above Romanian buttons, and an
 * English action line in that stack is the one thing on the card that does not
 * belong to the reader. `satisfies` ties every entry to a declared Studio key,
 * so a typo here is a typecheck failure rather than a row that renders its own
 * identifier.
 */
export const CODEVALANCHE_WORKSPACE_COMPUTER_USE_ACTION_KEYS = [
  "studio.core.computerUseActionClick",
  "studio.core.computerUseActionDoubleClick",
  "studio.core.computerUseActionDrag",
  "studio.core.computerUseActionInvoke",
  "studio.core.computerUseActionMiddleClick",
  "studio.core.computerUseActionOpenApplication",
  "studio.core.computerUseActionPress",
  "studio.core.computerUseActionRightClick",
  "studio.core.computerUseActionScreenshot",
  "studio.core.computerUseActionScroll",
  "studio.core.computerUseActionSetValue",
  "studio.core.computerUseActionStopControl",
  "studio.core.computerUseActionTakeControl",
  "studio.core.computerUseActionTripleClick",
  "studio.core.computerUseActionType",
  "studio.core.computerUseActionUseApplication",
] as const satisfies readonly CodevalancheStudioLocaleKey[]

type CodevalancheWorkspaceComputerUseActionKey =
  (typeof CODEVALANCHE_WORKSPACE_COMPUTER_USE_ACTION_KEYS)[number]

/**
 * What the agent is about to do, as a key plus its parameters.
 *
 * Coordinates travel as strings on purpose: a number placeholder is rendered
 * through Intl.NumberFormat, which turns the pixel column 1024 into "1,024" in
 * English and "1.024" in Romanian. `count` stays a number because the plural
 * category is selected from it.
 */
export type CodevalancheWorkspaceComputerUseActionDescriptor = Readonly<{
  key: CodevalancheWorkspaceComputerUseActionKey
  params?: Readonly<Record<string, string | number>>
}>

const COMPUTER_USE_ACTION_KEYS = new Set<string>(CODEVALANCHE_WORKSPACE_COMPUTER_USE_ACTION_KEYS)

function sanitizeComputerUseAction(
  action: CodevalancheWorkspaceComputerUseActionDescriptor | null | undefined,
): CodevalancheWorkspaceComputerUseActionDescriptor | null {
  if (!action || !COMPUTER_USE_ACTION_KEYS.has(action.key)) return null
  if (!action.params) return Object.freeze({ key: action.key })
  const params = Object.fromEntries(
    Object.entries(action.params).slice(0, 8).map(([name, value]) => [
      name,
      typeof value === "number"
        ? (Number.isFinite(value) ? value : 0)
        : String(value).slice(0, 120),
    ]),
  )
  return Object.freeze({ key: action.key, params: Object.freeze(params) })
}

export type CodevalancheWorkspaceComputerUseTool =
  | "browser_observe"
  | "browser_screenshot"
  | "browser_click"
  | "browser_hover"
  | "browser_scroll"
  | "browser_drag"
  | "browser_type"
  | "browser_press"
  | "browser_navigate"
  | "browser_history"

export type CodevalancheWorkspaceBrowserComputerUseSession = Readonly<{
  sessionId: string
  workspaceId: string
  status: "active"
  url: string
  title: string
  screenshotPath: string | null
  lastTool: CodevalancheWorkspaceComputerUseTool
  startedAt: string
  updatedAt: string
}>

export type CodevalancheWorkspaceNativeComputerUseStatus =
  | "observing"
  | "acting"
  | "waiting_app_approval"
  | "waiting_action_confirmation"
  | "stopped"
  | "failed"

export type CodevalancheWorkspaceComputerUsePendingDecision = Readonly<{
  kind: "app_access" | "action_confirmation"
  nonce: string
  decision: "allow_once" | "allow_always" | "deny" | null
  decidedAt: string | null
  /**
   * "conversation" when the question is asked in the run's own conversation:
   * the Activity panel then only mirrors it and says where to answer, so there
   * is one place to decide (CU-2).
   */
  answerIn?: "conversation"
}>

export type CodevalancheWorkspaceNativeComputerUseSession = Readonly<{
  sessionId: string
  workspaceId: string
  source: "native"
  status: CodevalancheWorkspaceNativeComputerUseStatus
  url: "http://127.0.0.1/studio/computer-use-pip"
  title: string
  lastTool: "computer_use_native"
  app: Readonly<{ id: string; displayName: string }>
  controlTier: "full" | "view_only" | "click_only" | "denied"
  target: Readonly<{ id: string; title: string | null }> | null
  action: CodevalancheWorkspaceComputerUseActionDescriptor | null
  pendingDecision: CodevalancheWorkspaceComputerUsePendingDecision | null
  failure: string | null
  startedAt: string
  updatedAt: string
}>

export type CodevalancheWorkspaceComputerUseSession =
  | CodevalancheWorkspaceBrowserComputerUseSession
  | CodevalancheWorkspaceNativeComputerUseSession

const sessions = new Map<string, CodevalancheWorkspaceComputerUseSession>()

export function recordCodevalancheWorkspaceComputerUseSession(input: {
  workspaceId: string
  tool: CodevalancheWorkspaceComputerUseTool
  url: string
  title?: string | null
  screenshotPath?: string | null
  nowMs?: number
}): CodevalancheWorkspaceBrowserComputerUseSession {
  const workspaceId = input.workspaceId.trim()
  if (!workspaceId || workspaceId.length > 160) throw new Error("computer_use_workspace_invalid")
  const parsedUrl = new URL(input.url)
  if (
    parsedUrl.protocol !== "http:"
    || (parsedUrl.hostname !== "127.0.0.1" && parsedUrl.hostname !== "localhost")
  ) throw new Error("computer_use_preview_url_invalid")
  const now = new Date(input.nowMs ?? Date.now()).toISOString()
  const previous = sessions.get(workspaceId)
  const previousBrowser = previous && !("source" in previous) ? previous : null
  const session = Object.freeze({
    sessionId: previousBrowser?.sessionId ?? `computer-use:${workspaceId}`,
    workspaceId,
    status: "active" as const,
    url: parsedUrl.toString(),
    title: input.title?.trim().slice(0, 240) || previousBrowser?.title || "Computer Use",
    screenshotPath: input.screenshotPath || previousBrowser?.screenshotPath || null,
    lastTool: input.tool,
    startedAt: previousBrowser?.startedAt ?? now,
    updatedAt: now,
  })
  sessions.set(workspaceId, session)
  return session
}

export function recordCodevalancheWorkspaceNativeComputerUseSession(input: {
  workspaceId: string
  sessionId: string
  status: CodevalancheWorkspaceNativeComputerUseStatus
  appId: string
  appDisplayName: string
  controlTier: CodevalancheWorkspaceNativeComputerUseSession["controlTier"]
  targetId: string | null
  targetTitle: string | null
  action: CodevalancheWorkspaceComputerUseActionDescriptor | null
  pendingDecision: Readonly<{
    kind: CodevalancheWorkspaceComputerUsePendingDecision["kind"]
    nonce: string
    answerIn?: "conversation"
  }> | null
  failure: string | null
  nowMs?: number
}): CodevalancheWorkspaceNativeComputerUseSession {
  const workspaceId = boundedIdentifier(input.workspaceId, 160, "computer_use_workspace_invalid")
  const sessionId = boundedIdentifier(input.sessionId, 240, "computer_use_session_invalid")
  const appId = boundedIdentifier(input.appId, 256, "computer_use_app_invalid")
  const targetId = input.targetId
    ? boundedIdentifier(input.targetId, 256, "computer_use_target_invalid")
    : null
  const now = new Date(input.nowMs ?? Date.now()).toISOString()
  const previous = sessions.get(workspaceId)
  const previousNative = previous && "source" in previous
    && previous.source === "native" && previous.sessionId === sessionId
    ? previous
    : null
  const pendingDecision = input.pendingDecision
    ? Object.freeze({
        kind: input.pendingDecision.kind,
        nonce: boundedIdentifier(input.pendingDecision.nonce, 256, "computer_use_nonce_invalid"),
        decision: null,
        decidedAt: null,
        ...(input.pendingDecision.answerIn === "conversation" ? { answerIn: "conversation" as const } : {}),
      })
    : null
  const session: CodevalancheWorkspaceNativeComputerUseSession = Object.freeze({
    sessionId,
    workspaceId,
    source: "native",
    status: input.status,
    url: "http://127.0.0.1/studio/computer-use-pip",
    title: input.targetTitle?.trim().slice(0, 240)
      || input.appDisplayName.trim().slice(0, 240)
      || "Computer Use",
    lastTool: "computer_use_native",
    app: Object.freeze({
      id: appId,
      displayName: input.appDisplayName.trim().slice(0, 240) || "Approved application",
    }),
    controlTier: input.controlTier,
    target: targetId
      ? Object.freeze({ id: targetId, title: input.targetTitle?.trim().slice(0, 240) || null })
      : null,
    action: sanitizeComputerUseAction(input.action),
    pendingDecision,
    failure: input.failure?.trim().slice(0, 240) || null,
    startedAt: previousNative?.startedAt ?? now,
    updatedAt: now,
  })
  sessions.set(workspaceId, session)
  return session
}

export function settleCodevalancheWorkspaceComputerUseDecision(input: {
  workspaceId: string
  nonce: string
  decision: "allow_once" | "allow_always" | "deny"
  nowMs?: number
}): Readonly<{
  ok: true
  session: CodevalancheWorkspaceNativeComputerUseSession
}> | Readonly<{
  ok: false
  error: "computer_use_decision_stale"
}> {
  const session = sessions.get(input.workspaceId.trim())
  const pending = session && "source" in session && session.source === "native"
    ? session.pendingDecision
    : null
  if (!session || !("source" in session) || session.source !== "native" || !pending
    || pending.nonce !== input.nonce || pending.decision !== null) {
    return { ok: false, error: "computer_use_decision_stale" }
  }
  const now = new Date(input.nowMs ?? Date.now()).toISOString()
  const next: CodevalancheWorkspaceNativeComputerUseSession = Object.freeze({
    ...session,
    status: input.decision === "deny"
      ? "stopped"
      : pending.kind === "app_access" ? "observing" : "acting",
    pendingDecision: Object.freeze({
      ...pending,
      decision: input.decision,
      decidedAt: now,
    }),
    updatedAt: now,
  })
  sessions.set(session.workspaceId, next)
  return { ok: true, session: next }
}

export function readCodevalancheWorkspaceComputerUseSession(
  workspaceId: string,
  nowMs = Date.now(),
): CodevalancheWorkspaceComputerUseSession | null {
  const session = sessions.get(workspaceId)
  if (!session) return null
  // A question still waiting for the person never ages out: the native
  // harness waits for its answer as long as they take, and dropping the row
  // here made a late Allow fail with "could not apply" (#195). The row is
  // rewritten (and the clock applies again) when the run ends, is stopped or
  // the question is answered. One row per workspace keeps this bounded.
  if (isWaitingForTheirAnswer(session)) return session
  if (nowMs - Date.parse(session.updatedAt) > CODEVALANCHE_WORKSPACE_COMPUTER_USE_SESSION_TTL_MS) {
    sessions.delete(workspaceId)
    return null
  }
  return session
}

function isWaitingForTheirAnswer(session: CodevalancheWorkspaceComputerUseSession): boolean {
  return "source" in session
    && session.source === "native"
    && session.pendingDecision !== null
    && session.pendingDecision.decision === null
}

export function clearCodevalancheWorkspaceComputerUseSession(workspaceId: string) {
  sessions.delete(workspaceId)
}

function boundedIdentifier(value: string, maximum: number, error: string): string {
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maximum || !/^[a-zA-Z0-9_.:-]+$/u.test(trimmed)) {
    throw new Error(error)
  }
  return trimmed
}
