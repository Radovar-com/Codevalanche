import type { SessionContext } from "../session/sessionTypes.ts"
import {
  buildWorkspaceConversationActivityMutationLockKey,
} from "./workspaceConversationActivity.ts"
import { touchWorkspaceConversation } from "./workspaceConversations.ts"
import type {
  CodevalancheWorkspaceRunConversationMessage as CodevalancheWorkspaceConversationMessage,
  CodevalancheWorkspaceRunConversationMessageInput as CodevalancheWorkspaceConversationMessageInput,
} from "./workspaceConversationMessages.ts"
import { withCodevalancheWorkspaceMutationLock } from "./workspaceMutationMutex.ts"
import { getCodevalancheWorkspace } from "./workspaceStore.ts"
import type { CodevalancheWorkspaceTenantContext } from "./workspaceTenantContext.ts"

export type CodevalancheWorkspaceConversationMessageTurnState =
  | {
      state: "missing"
      userMessage: null
      assistantMessage: null
      activityProjected: false
    }
  | {
      state: "started" | "in_progress"
      userMessage: CodevalancheWorkspaceConversationMessage
      assistantMessage: null
      activityProjected: boolean
    }
  | {
      state: "terminal"
      userMessage: CodevalancheWorkspaceConversationMessage
      assistantMessage: CodevalancheWorkspaceConversationMessage
      activityProjected: boolean
    }

export type CodevalancheWorkspaceConversationMessageTerminalCommit = {
  state: "committed" | "replayed"
  userMessage: CodevalancheWorkspaceConversationMessage
  assistantMessage: CodevalancheWorkspaceConversationMessage
  activityProjected: boolean
}

export type CodevalancheWorkspaceConversationMessageTurnBeginInput = {
  workspaceId: string
  conversationId?: string | null
  userMessage: CodevalancheWorkspaceConversationMessageInput
  createIfMissing?: boolean
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
  dependencies?: {
    touchConversation?: typeof touchWorkspaceConversation
  }
}

export type CodevalancheWorkspaceConversationMessageTurnCommitInput = {
  workspaceId: string
  conversationId?: string | null
  expectedUserMessage: CodevalancheWorkspaceConversationMessageInput
  assistantMessage: CodevalancheWorkspaceConversationMessageInput
  beforeCommit?: () => void
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
  dependencies?: {
    touchConversation?: typeof touchWorkspaceConversation
  }
}

export class CodevalancheWorkspaceConversationMessageTurnConflictError extends Error {
  constructor(message = "Conversation turn conflicts with its durable ledger binding.") {
    super(message)
    this.name = "CodevalancheWorkspaceConversationMessageTurnConflictError"
  }
}

type InspectedTurn = Exclude<
  CodevalancheWorkspaceConversationMessageTurnState,
  { state: "missing" }
>

/** The rows one turn can touch: its run in this conversation, plus the fence and terminal ids. */
type CodevalancheWorkspaceConversationMessageTurnSelection = {
  workspaceId: string
  workspaceRoot: string
  conversationId: string
  runId: string
  messageIds: string[]
}

export type CodevalancheWorkspaceConversationMessageTurnLedgerSeam = {
  parseMessage(value: unknown): CodevalancheWorkspaceConversationMessage
  normalizeConversationId(value?: string | null): string
  read(input: CodevalancheWorkspaceConversationMessageTurnSelection): Promise<CodevalancheWorkspaceConversationMessage[]>
  update(input: CodevalancheWorkspaceConversationMessageTurnSelection & {
    updater(existing: CodevalancheWorkspaceConversationMessage[]): CodevalancheWorkspaceConversationMessage[]
  }): Promise<unknown>
}

function turnSelection(input: {
  workspaceId: string
  workspaceRoot: string
  expectedUser: CodevalancheWorkspaceConversationMessage
  expectedAssistant?: CodevalancheWorkspaceConversationMessage | null
}): CodevalancheWorkspaceConversationMessageTurnSelection {
  return {
    workspaceId: input.workspaceId,
    workspaceRoot: input.workspaceRoot,
    conversationId: input.expectedUser.conversationId,
    runId: input.expectedUser.runId!,
    messageIds: [input.expectedUser.id, ...(input.expectedAssistant ? [input.expectedAssistant.id] : [])],
  }
}

export async function beginWorkspaceConversationMessageTurnCas(
  input: CodevalancheWorkspaceConversationMessageTurnBeginInput,
  seam: CodevalancheWorkspaceConversationMessageTurnLedgerSeam,
): Promise<CodevalancheWorkspaceConversationMessageTurnState> {
  const workspace = await getCodevalancheWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
    session: input.session,
  })
  const conversationId = seam.normalizeConversationId(input.conversationId)
  const expectedUser = seam.parseMessage({
    ...input.userMessage,
    conversationId,
    role: "user",
    runStatus: null,
  })
  if (!expectedUser.runId) {
    throw new CodevalancheWorkspaceConversationMessageTurnConflictError(
      "A durable conversation turn fence requires a run id.",
    )
  }
  const runId = expectedUser.runId

  return withCodevalancheWorkspaceMutationLock(
    buildWorkspaceConversationActivityMutationLockKey({
      workspaceId: workspace.id,
      conversationId,
    }),
    async () => {
      let result: CodevalancheWorkspaceConversationMessageTurnState | null = null
      if (input.createIfMissing === false) {
        const existing = await seam.read(turnSelection({
          workspaceId: workspace.id,
          workspaceRoot: workspace.rootDir,
          expectedUser,
        }))
        const inspected = inspectTurn(existing, expectedUser, seam)
        if (!inspected) {
          return {
            state: "missing",
            userMessage: null,
            assistantMessage: null,
            activityProjected: false,
          }
        }
        result = inspected
      } else {
        try {
          await seam.update({
            ...turnSelection({ workspaceId: workspace.id, workspaceRoot: workspace.rootDir, expectedUser }),
            updater: (existing) => {
              const inspected = inspectTurn(existing, expectedUser, seam)
              if (inspected) {
                result = inspected
                return existing
              }
              result = {
                state: "started",
                userMessage: expectedUser,
                assistantMessage: null,
                activityProjected: false,
              }
              return [...existing, expectedUser]
            },
          })
        } catch (cause) {
          result = await readBackTurn({
            workspaceId: workspace.id,
            workspaceRoot: workspace.rootDir,
            expectedUser,
            cause,
          }, seam)
        }
      }

      const committed = requireTurnState(result)
      if (committed.state === "missing") return committed
      const activityMessage = committed.assistantMessage ?? committed.userMessage
      const activityProjected = await projectActivity({
        workspaceId: workspace.id,
        workspaceRoot: workspace.rootDir,
        conversationId,
        runId,
        message: activityMessage,
        touchConversation: input.dependencies?.touchConversation ?? touchWorkspaceConversation,
      })
      if (!activityProjected) {
        await assertReadBack({
          workspaceId: workspace.id,
          workspaceRoot: workspace.rootDir,
          expectedUser,
          expectedAssistant: committed.assistantMessage,
        }, seam)
      }
      return { ...committed, activityProjected }
    },
  )
}

export async function commitWorkspaceConversationMessageTurnCas(
  input: CodevalancheWorkspaceConversationMessageTurnCommitInput,
  seam: CodevalancheWorkspaceConversationMessageTurnLedgerSeam,
): Promise<CodevalancheWorkspaceConversationMessageTerminalCommit> {
  const workspace = await getCodevalancheWorkspace(input.workspaceId, {
    tenantContext: input.tenantContext,
    session: input.session,
  })
  const conversationId = seam.normalizeConversationId(input.conversationId)
  const expectedUser = seam.parseMessage({
    ...input.expectedUserMessage,
    conversationId,
    role: "user",
    runStatus: null,
  })
  const expectedAssistant = seam.parseMessage({
    ...input.assistantMessage,
    conversationId,
    role: "assistant",
  })
  if (!expectedUser.runId || expectedAssistant.runId !== expectedUser.runId || !expectedAssistant.runStatus) {
    throw new CodevalancheWorkspaceConversationMessageTurnConflictError(
      "A terminal conversation turn must match a durable fence and carry a status.",
    )
  }
  const runId = expectedUser.runId

  return withCodevalancheWorkspaceMutationLock(
    buildWorkspaceConversationActivityMutationLockKey({
      workspaceId: workspace.id,
      conversationId,
    }),
    async () => {
      let result: CodevalancheWorkspaceConversationMessageTerminalCommit | null = null
      try {
        await seam.update({
          ...turnSelection({ workspaceId: workspace.id, workspaceRoot: workspace.rootDir, expectedUser, expectedAssistant }),
          updater: (existing) => {
            input.beforeCommit?.()
            const inspected = inspectTurn(existing, expectedUser, seam)
            if (!inspected) {
              throw new CodevalancheWorkspaceConversationMessageTurnConflictError(
                "The durable conversation turn fence is missing.",
              )
            }
            if (inspected.state === "terminal") {
              if (!isSameTerminal(inspected.assistantMessage, expectedAssistant)) {
                throw new CodevalancheWorkspaceConversationMessageTurnConflictError(
                  "The conversation turn already has a different terminal outcome.",
                )
              }
              result = {
                state: "replayed",
                userMessage: inspected.userMessage,
                assistantMessage: inspected.assistantMessage,
                activityProjected: false,
              }
              return existing
            }
            result = {
              state: "committed",
              userMessage: inspected.userMessage,
              assistantMessage: expectedAssistant,
              activityProjected: false,
            }
            return [...existing, expectedAssistant]
          },
        })
      } catch (cause) {
        const readBack = await readBackTurn({
          workspaceId: workspace.id,
          workspaceRoot: workspace.rootDir,
          expectedUser,
          expectedAssistant,
          cause,
        }, seam)
        if (readBack.state !== "terminal") throw cause
        result = {
          state: "replayed",
          userMessage: readBack.userMessage,
          assistantMessage: readBack.assistantMessage,
          activityProjected: false,
        }
      }

      const committed = requireTerminalCommit(result)
      const activityProjected = await projectActivity({
        workspaceId: workspace.id,
        workspaceRoot: workspace.rootDir,
        conversationId,
        runId,
        message: committed.assistantMessage,
        touchConversation: input.dependencies?.touchConversation ?? touchWorkspaceConversation,
      })
      if (!activityProjected) {
        await assertReadBack({
          workspaceId: workspace.id,
          workspaceRoot: workspace.rootDir,
          expectedUser,
          expectedAssistant: committed.assistantMessage,
        }, seam)
      }
      return { ...committed, activityProjected }
    },
  )
}

function inspectTurn(
  messages: CodevalancheWorkspaceConversationMessage[],
  expectedUser: CodevalancheWorkspaceConversationMessage,
  seam: CodevalancheWorkspaceConversationMessageTurnLedgerSeam,
): InspectedTurn | null {
  const turnMessages = messages.filter((message) =>
    seam.normalizeConversationId(message.conversationId) === expectedUser.conversationId &&
    message.runId === expectedUser.runId
  )
  const userMessage = turnMessages.find((message) => message.role === "user") ?? null
  const assistantMessage = turnMessages.find((message) => message.role === "assistant") ?? null
  if (!userMessage && !assistantMessage) return null
  if (!userMessage || !isSameFence(userMessage, expectedUser)) {
    throw new CodevalancheWorkspaceConversationMessageTurnConflictError()
  }
  if (!assistantMessage) {
    return {
      state: "in_progress",
      userMessage,
      assistantMessage: null,
      activityProjected: false,
    }
  }
  if (!assistantMessage.runStatus) {
    throw new CodevalancheWorkspaceConversationMessageTurnConflictError(
      "The conversation turn contains a non-terminal assistant record.",
    )
  }
  return {
    state: "terminal",
    userMessage,
    assistantMessage,
    activityProjected: false,
  }
}

function isSameFence(
  persisted: CodevalancheWorkspaceConversationMessage,
  expected: CodevalancheWorkspaceConversationMessage,
) {
  return persisted.id === expected.id &&
    persisted.conversationId === expected.conversationId &&
    persisted.role === "user" &&
    persisted.title === expected.title &&
    persisted.body === expected.body &&
    persisted.modelId === expected.modelId &&
    persisted.runId === expected.runId &&
    persisted.runStatus === null
}

function isSameTerminal(
  persisted: CodevalancheWorkspaceConversationMessage,
  expected: CodevalancheWorkspaceConversationMessage,
) {
  return persisted.id === expected.id &&
    persisted.conversationId === expected.conversationId &&
    persisted.role === "assistant" &&
    persisted.title === expected.title &&
    persisted.body === expected.body &&
    persisted.modelId === expected.modelId &&
    persisted.runId === expected.runId &&
    persisted.runStatus === expected.runStatus
}

async function readBackTurn(input: {
  workspaceId: string
  workspaceRoot: string
  expectedUser: CodevalancheWorkspaceConversationMessage
  expectedAssistant?: CodevalancheWorkspaceConversationMessage
  cause: unknown
}, seam: CodevalancheWorkspaceConversationMessageTurnLedgerSeam) {
  try {
    const messages = await seam.read(turnSelection(input))
    const inspected = inspectTurn(messages, input.expectedUser, seam)
    if (!inspected) throw input.cause
    if (
      input.expectedAssistant &&
      (inspected.state !== "terminal" ||
        !isSameTerminal(inspected.assistantMessage, input.expectedAssistant))
    ) {
      throw input.cause
    }
    return inspected
  } catch (readError) {
    if (readError instanceof CodevalancheWorkspaceConversationMessageTurnConflictError) throw readError
    throw input.cause
  }
}

async function assertReadBack(input: {
  workspaceId: string
  workspaceRoot: string
  expectedUser: CodevalancheWorkspaceConversationMessage
  expectedAssistant: CodevalancheWorkspaceConversationMessage | null
}, seam: CodevalancheWorkspaceConversationMessageTurnLedgerSeam) {
  const messages = await seam.read(turnSelection(input))
  const inspected = inspectTurn(messages, input.expectedUser, seam)
  if (!inspected) throw new Error("Conversation message turn disappeared after its ledger commit.")
  if (
    input.expectedAssistant &&
    (inspected.state !== "terminal" ||
      !isSameTerminal(inspected.assistantMessage, input.expectedAssistant))
  ) {
    throw new CodevalancheWorkspaceConversationMessageTurnConflictError(
      "Conversation terminal read-back did not match the committed outcome.",
    )
  }
}

async function projectActivity(input: {
  workspaceId: string
  workspaceRoot: string
  conversationId: string
  runId: string
  message: CodevalancheWorkspaceConversationMessage
  touchConversation: typeof touchWorkspaceConversation
}) {
  try {
    await input.touchConversation({
      workspaceId: input.workspaceId,
      workspaceRoot: input.workspaceRoot,
      conversationId: input.conversationId,
      lastRunId: input.runId,
      acceptedMessage: {
        id: input.message.id,
        runId: input.runId,
        createdAt: input.message.createdAt,
        phase: input.message.role === "assistant" ? "terminal" : "started",
      },
    })
    return true
  } catch {
    return false
  }
}

function requireTurnState(value: CodevalancheWorkspaceConversationMessageTurnState | null) {
  if (!value) throw new Error("Conversation message turn CAS returned no state.")
  return value
}

function requireTerminalCommit(value: CodevalancheWorkspaceConversationMessageTerminalCommit | null) {
  if (!value) throw new Error("Conversation message terminal CAS returned no state.")
  return value
}
