/**
 * A FOLLOW-UP SENT WHILE "NEW TASK" IS STILL BECOMING A CONVERSATION
 * (lane L2-A, round 6 — product probe flow 1 "materializing", main fbd8c57ab).
 *
 * The first message sent from New task creates the conversation it will run
 * in, then moves the person there. For that moment the Studio holds New task's
 * submit lock, so a second message sent before the conversation exists used to
 * end the submit with "busy": nothing was sent, the words stayed in New task's
 * box, and creating the conversation then cleared that box (it belongs to the
 * first message) and moved the person away from it. Zero requests, no row, no
 * words, nothing said — on both Steer and Queue.
 *
 * The follow-up belongs to the conversation being created, behind the message
 * that is creating it. So it waits for that conversation, and once the Studio
 * shows it, it goes into that conversation's durable queue through the same
 * door every follow-up uses — decided by the render that belongs to the new
 * conversation, never posted into New task's own queue (which would start a
 * second, separate conversation).
 *
 * If the conversation is never created, or the person has gone elsewhere
 * before it is shown, the words come back to a message box with a sentence.
 */

import type { AgentChatMaterializedRunContext } from "./agentChatDraftConversationMaterialization.ts"

/** The conversation a New task became: where its follow-ups belong. */
export type AgentChatMaterializedConversation = Pick<
  AgentChatMaterializedRunContext,
  "workspaceId" | "conversationId" | "conversationKey"
>

type AgentChatMaterializingDraftHandle = {
  /** Idempotent: the first call decides what the waiting follow-ups see. */
  settle(conversation: AgentChatMaterializedConversation | null): void
}

type AgentChatMaterializingDraftOwner = {
  draftId?: string
  isRetired(): boolean
  acknowledged(): boolean
  releasePresentation(nextConversationKey: string): void
  release(): void
  /** The person opened another New task: the send goes on, New task's box and screen are no longer its. */
  detach(): void
  /** New task is on screen: what its Send would use if the person left now. */
  keep?(): void
  /** The person opened another conversation, and the send goes on without New task. */
  isDetached?(): boolean
}

/** What New task's box holds for the next message. `files` (by `localId`) and `references` leave out those of the message on its way. */
export type UnsentEdit = { id: string; contentIntent: string; body: string; files?: readonly string[]; references?: readonly string[] }

export type AgentChatMaterializingDrafts = {
  /** The first message from this New task started creating its conversation. */
  open(draftConversationKey: string, owner?: AgentChatMaterializingDraftOwner): AgentChatMaterializingDraftHandle
  /**
   * The conversation this New task is becoming — while it is being created,
   * and after, until the Studio has moved off New task. Both windows are the
   * same to the person: the page still shows New task, the first message is
   * starting, and a message sent now belongs behind it.
   */
  get(draftConversationKey: string): Promise<AgentChatMaterializedConversation | null> | null
  /**
   * "+" was pressed while New task's message was still on its way. The next
   * message belongs to the task just opened, never behind the previous one.
   * Whether there was such a message.
   */
  detach(draftConversationKey: string): boolean
  noteEdit(draftConversationKey: string, edit: (Omit<UnsentEdit, "contentIntent"> & { contentIntent?: string }) | null): void
  /**
   * After Studio leaves New task, remove a completed handoff or release a
   * pending handoff whose source authority was retired.
   */
  observeCommittedConversation(activeConversationKey: string): UnsentEdit | undefined
}

export function createAgentChatMaterializingDrafts(): AgentChatMaterializingDrafts {
  type Entry = {
    promise: Promise<AgentChatMaterializedConversation | null>
    target?: AgentChatMaterializedConversation | null
    edit?: UnsentEdit
    owner?: AgentChatMaterializingDraftOwner
    settle: (conversation: AgentChatMaterializedConversation | null) => void
  }
  const entries = new Map<string, Entry>()
  return {
    open(draftConversationKey, owner) {
      // One creation per New task at a time (the submit lock guarantees it);
      // an older entry still here is answered "no conversation" first.
      entries.get(draftConversationKey)?.settle(null)
      let resolve!: (conversation: AgentChatMaterializedConversation | null) => void
      const promise = new Promise<AgentChatMaterializedConversation | null>((done) => { resolve = done })
      const entry: Entry = {
        promise,
        owner,
        settle: (conversation: AgentChatMaterializedConversation | null) => {
          if (entry.target !== undefined) return
          entry.target = conversation
          // No conversation: nothing left to wait for.
          if (!conversation && entries.get(draftConversationKey) === entry) entries.delete(draftConversationKey)
          resolve(conversation)
        },
      }
      entries.set(draftConversationKey, entry)
      return { settle: entry.settle }
    },
    get(draftConversationKey) {
      return entries.get(draftConversationKey)?.promise ?? null
    },
    detach(draftConversationKey) {
      const entry = entries.get(draftConversationKey)
      if (!entry) return false
      entries.delete(draftConversationKey)
      entry.owner?.detach()
      return true
    },
    noteEdit(draftConversationKey, edit) {
      const entry = entries.get(draftConversationKey)
      if (!entry) return
      entry.edit = edit && (edit.body.trim() || edit.files?.length || edit.references?.length) && edit.contentIntent && edit.id === entry.owner?.draftId
        ? { id: edit.id, contentIntent: edit.contentIntent, body: edit.body,
            ...(edit.files?.length ? { files: edit.files } : {}), ...(edit.references?.length ? { references: edit.references } : {}) } : undefined
    },
    observeCommittedConversation(activeConversationKey) {
      let carry: UnsentEdit | undefined
      for (const [draftConversationKey, entry] of entries) {
        if (draftConversationKey === activeConversationKey) {
          entry.owner?.keep?.()
          continue
        }
        if (entry.target !== undefined) {
          entries.delete(draftConversationKey)
          if (entry.edit && entry.target?.conversationKey === activeConversationKey &&
            entry.owner?.acknowledged() && !entry.owner.isRetired()) carry = entry.edit
          entry.owner?.releasePresentation(activeConversationKey)
        } else if (entry.owner?.isRetired()) {
          entry.settle(null)
          entry.owner.release()
        } else if (entry.owner?.isDetached?.()) {
          entries.delete(draftConversationKey)
        }
      }
      return carry
    },
  }
}

export const AGENT_CHAT_MATERIALIZED_DOOR_TIMEOUT_MS = 15_000

/**
 * The composer's queue door as the last committed render holds it, and the
 * follow-ups waiting for a particular conversation's door.
 *
 * EVENT-DRIVEN (lane L2-A, round 7). The container's effect reports every
 * commit: which conversation the Studio now shows, and that render's queue
 * door — or none while its chat state is not yet that conversation's own. A
 * waiting follow-up is answered BY that report: the created conversation's
 * door when it is committed, "no" when the Studio commits a conversation that
 * is neither New task nor the created one. The only timer is one deadline per
 * wait. RETIRED: a 25 ms loop re-reading refs until the page moved.
 */
export type AgentChatCommittedFollowUpDoors<Door> = {
  /** React committed a render of `conversationKey`; `door` is null while its chat state is not its own yet. */
  commit(conversationKey: string, door: Door | null): void
  /**
   * The created conversation's door, once the Studio commits it. `null` when
   * the person is on neither New task nor that conversation (the words must
   * not follow them into a conversation they did not send them to), or when
   * it is not shown before the deadline.
   */
  waitForDoor(input: {
    sourceConversationKey: string
    targetConversationKey: string
    timeoutMs?: number
  }): Promise<Door | null>
}

export function createAgentChatCommittedFollowUpDoors<Door>(options: {
  setTimeoutImpl?: (callback: () => void, delayMs: number) => unknown
  clearTimeoutImpl?: (handle: unknown) => void
} = {}): AgentChatCommittedFollowUpDoors<Door> {
  const setTimeoutImpl = options.setTimeoutImpl ?? ((callback: () => void, delayMs: number) => setTimeout(callback, delayMs))
  const clearTimeoutImpl = options.clearTimeoutImpl ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  let committed: { conversationKey: string; door: Door | null } | null = null
  const waiters = new Set<(current: { conversationKey: string; door: Door | null }) => void>()
  return {
    commit(conversationKey, door) {
      committed = { conversationKey, door }
      for (const waiter of [...waiters]) waiter(committed)
    },
    waitForDoor(input) {
      return new Promise<Door | null>((resolve) => {
        let settled = false
        let deadline: unknown = null
        const finish = (door: Door | null) => {
          if (settled) return
          settled = true
          waiters.delete(decide)
          if (deadline !== null) clearTimeoutImpl(deadline)
          resolve(door)
        }
        function decide(current: { conversationKey: string; door: Door | null }) {
          if (current.conversationKey === input.targetConversationKey) {
            // Shown, but its chat state is not its own yet: the next commit brings the door.
            if (current.door) finish(current.door)
            return
          }
          if (current.conversationKey !== input.sourceConversationKey) finish(null)
        }
        if (committed) decide(committed)
        if (settled) return
        waiters.add(decide)
        deadline = setTimeoutImpl(() => finish(null), input.timeoutMs ?? AGENT_CHAT_MATERIALIZED_DOOR_TIMEOUT_MS)
      })
    },
  }
}
