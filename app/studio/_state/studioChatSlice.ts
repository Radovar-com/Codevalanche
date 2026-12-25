// Chat slice of the studio reducer: prompts, attachments, runs, plan state.

import type { StudioAction, StudioState } from "./studioReducer.ts"
import { decodeCodevalancheAgentDefaultChoice } from "../../../lib/ai/codevalancheAgentDefaultChoiceCodec.ts"
import { CodevalancheModelChoiceSchema } from "../../../lib/codevalanche/workspace/codevalancheModelChoiceSchema.ts"
import { classifyCodevalancheModelSelection } from "../../../lib/ai/codevalancheProviderContracts.ts"
import type { CreateInitialStudioStateInput, StudioChatRunLocalEntry, StudioChatPlanState, StudioChatState, StudioChatRunSelectionState } from "./studioReducer.ts"
import {
  appendCodevalancheStudioSteerSegmentMarks,
  carryCodevalancheStudioSteerSegments,
} from "../_components/containers/codevalancheStudioSteerSegments.ts"

/**
 * Item 2: an entry rewritten under the same id keeps the cut that is still
 * true of its new text (the run ended and its final answer replaced the
 * streamed words; a watched run was stopped). A rewrite that changed those
 * words drops it. See `carryCodevalancheStudioSteerSegments`.
 */
function withCarriedSteerSegments(previous: StudioChatRunLocalEntry | undefined, next: StudioChatRunLocalEntry): StudioChatRunLocalEntry {
  if (!previous?.steerSegments?.length) return next
  // A cut the writer computed itself stands; one only spread over from the
  // previous entry (`{ ...entry, body }`) is re-checked against the new body.
  if (next.steerSegments && next.steerSegments !== previous.steerSegments) return next
  const carried = carryCodevalancheStudioSteerSegments(previous, next.body)
  return carried ? { ...withoutSteerSegments(next), ...carried } : withoutSteerSegments(next)
}

function withoutSteerSegments(entry: StudioChatRunLocalEntry): StudioChatRunLocalEntry {
  if (!("steerSegments" in entry) && !("steerSegmentLead" in entry)) return entry
  const { steerSegments: _dropped, steerSegmentLead: _droppedLead, ...rest } = entry
  return rest
}

/**
 * How far a server-derived run start must sit from the current anchor before
 * the live row is re-anchored. Below this the number is the same number with
 * scheduling jitter on it, and the row renders whole seconds anyway.
 */
const STUDIO_CHAT_RUN_CLOCK_REANCHOR_TOLERANCE_MS = 250

export function createInitialStudioChatState(
  input: Pick<
    CreateInitialStudioStateInput,
    "chatModelOptions" | "selectedChatModelId" | "chatModelsStatus" | "attachmentBatchId"
  > = {},
): StudioChatState {
  return {
    agentPrompt: "",
    composerReferences: [],
    chatModelOptions: input.chatModelOptions || [],
    chatModelsStatus: input.chatModelsStatus || "loading",
    chatModelsFallbackReason: null,
    chatModelsReadOnlyPresentation: false,
    chatModelConnections: [],
    chatProviderCatalogs: [],
    selectedChatModelId: input.selectedChatModelId || "",
    chatModelPickerOpen: false,
    chatModelPickerView: "root",
    chatModelPickerAnchor: null,
    isRunningAgent: false,
    runningStatusIndex: 0,
    runningStatusLabel: "",
    runningElapsedMs: 0,
    runningStartedAtMs: null,
    pendingPrompt: null,
    queuedPrompts: [],
    localEntries: [],
    plan: createInitialStudioChatPlanState(),
    attachmentBatchId: input.attachmentBatchId || "",
    pendingChatAttachments: [],
    latestRun: null,
    copiedChatMessageId: null,
    collapsedChangedFilesByMessageId: {},
    showScrollToBottom: false,
  }
}

export function createInitialStudioChatPlanState(): StudioChatPlanState {
  return {
    status: "idle",
    planId: null,
    summary: "",
    steps: [],
    editedAt: null,
  }
}

export function reduceStudioChat(state: StudioState, action: StudioAction): StudioState {
  switch (action.type) {
    case "chat/setPrompt":
      return {
        ...state,
        chat: {
          ...state.chat,
          agentPrompt: action.prompt,
        },
      }
    case "chat/setComposerReferences":
      return {
        ...state,
        chat: {
          ...state.chat,
          // Copied, never aliased: the caller's array is often the previous
          // state's array with one entry appended, and sharing it would make a
          // later mutation invisible to React.
          composerReferences: [...action.references],
        },
      }
    case "chat/setModelDiscovery": {
      const previousIsAvailable = action.models.some((model) => model.id === state.chat.selectedChatModelId)
      const previousSelectionId = state.chat.selectedChatModelId?.trim()
      const hasConcretePreviousSelection = Boolean(previousSelectionId && previousSelectionId !== "auto")
      const { selectedChatModelId: _previousId, selectedChatRunChoice: _previousChoice, selectedChatModelChoice: _previousExactChoice, ...presentation } = state.chat
      const selection: StudioChatRunSelectionState = state.chat.selectedChatRunChoice ? { selectedChatRunChoice: state.chat.selectedChatRunChoice }
        : { selectedChatModelId: previousIsAvailable || hasConcretePreviousSelection ? state.chat.selectedChatModelId ?? "" : "",
          ...(state.chat.selectedChatModelChoice ? { selectedChatModelChoice: state.chat.selectedChatModelChoice } : {}) }
      return {
        ...state,
        chat: {
          ...presentation,
          chatModelOptions: action.models,
          chatModelsStatus: action.status,
          chatModelsFallbackReason: action.fallbackReason,
          chatModelsReadOnlyPresentation: false,
          // An answer that named no connections is not evidence that there are
          // none, so the last known list stands rather than being wiped by a
          // producer that simply did not publish them.
          chatModelConnections: action.connections ?? state.chat.chatModelConnections,
          // Same rule, same reason: an answer that published no per-provider
          // states is not evidence that no provider has a catalog.
          chatProviderCatalogs: action.providerCatalogs ?? state.chat.chatProviderCatalogs,
          ...(action.configuredConnectionInventory !== undefined ? { chatConfiguredConnectionInventory: action.configuredConnectionInventory } : {}),
          ...selection,
        },
      }
    }
    case "chat/adoptModelCatalogPresentation":
      return { ...state, chat: { ...state.chat, chatModelOptions: action.models ?? state.chat.chatModelOptions,
        chatModelsStatus: action.models === undefined ? state.chat.chatModelOptions.length ? "mixed" : "fallback" : action.status,
        chatModelsFallbackReason: action.fallbackReason, chatModelsReadOnlyPresentation: true, chatModelConnections: action.connections ?? state.chat.chatModelConnections,
        chatProviderCatalogs: action.providerCatalogs ?? state.chat.chatProviderCatalogs,
        ...(action.configuredConnectionInventory !== undefined ? { chatConfiguredConnectionInventory: action.configuredConnectionInventory } : {}) } }
    case "chat/setModelsStatus":
      return {
        ...state,
        chat: {
          ...state.chat,
          chatModelsStatus: action.status,
          chatModelsFallbackReason: action.fallbackReason,
        },
      }
    case "chat/setSelectedModelId": {
      const { selectedChatRunChoice: _previousChoice, selectedChatModelChoice: _previousExactChoice, ...chat } = state.chat
      return {
        ...state,
        chat: {
          ...chat,
          selectedChatModelId: action.modelId,
        },
      }
    }
    case "chat/setSelectedRunModelChoice": {
      const choice = decodeCodevalancheAgentDefaultChoice(action.choice)
      const { selectedChatModelId: _previousId, selectedChatRunChoice: _previousChoice, selectedChatModelChoice: _previousExactChoice, ...chat } = state.chat
      if (choice) return Object.hasOwn(action, "modelId") ? state : { ...state, chat: { ...chat, selectedChatRunChoice: choice } }
      const exact = CodevalancheModelChoiceSchema.safeParse(action.choice)
      const selected = classifyCodevalancheModelSelection(action.modelId ?? "")
      if (!exact.success || selected.kind !== "qualified" || selected.driverId !== exact.data.driverId || selected.modelId !== exact.data.modelId) return state
      return { ...state, chat: { ...chat, selectedChatModelId: action.modelId!, selectedChatModelChoice: exact.data } }
    }
    case "chat/setModelPickerOpen":
      return {
        ...state,
        chat: {
          ...state.chat,
          chatModelPickerOpen: action.open,
        },
      }
    case "chat/setModelPickerView":
      return {
        ...state,
        chat: {
          ...state.chat,
          chatModelPickerView: action.view,
        },
      }
    case "chat/setModelPickerAnchor":
      return {
        ...state,
        chat: {
          ...state.chat,
          chatModelPickerAnchor: action.anchor,
        },
      }
    case "chat/setRunning":
      return {
        ...state,
        chat: {
          ...state.chat,
          isRunningAgent: action.isRunning,
          runningStartedAtMs: action.isRunning ? action.startedAtMs : null,
        },
      }
    case "chat/setRunningProgress":
      if (
        state.chat.runningStatusIndex === (typeof action.statusIndex === "number" ? action.statusIndex : state.chat.runningStatusIndex) &&
        state.chat.runningStatusLabel === (action.label ?? state.chat.runningStatusLabel) &&
        state.chat.runningElapsedMs === action.elapsedMs
      ) {
        return state
      }
      return {
        ...state,
        chat: {
          ...state.chat,
          runningStatusIndex: typeof action.statusIndex === "number" ? action.statusIndex : state.chat.runningStatusIndex,
          runningStatusLabel: action.label ?? state.chat.runningStatusLabel,
          runningElapsedMs: action.elapsedMs,
        },
      }
    case "chat/setRunningStartedAt": {
      // The server's start REPLACES the local one, in either direction.
      //
      // The first shape of this case only accepted a value older than the
      // current anchor, on the theory that the server's start must precede the
      // optimistic local one. It is the other way round: the local anchor is
      // `Date.now()` at submit, the run is created after the POST arrives, so
      // `run.started` is always LATER and every heartbeat was discarded --
      // the case existed and did nothing (adversarial pass 1, 2026-09-05).
      //
      // The server's number is the authority: it is the same number the run
      // carries in the durable log, it does not move when the row is rebuilt,
      // and the correction it applies at the first heartbeat is the POST's own
      // latency -- sub-second, below the row's one-second resolution.
      //
      // Two guards, both about not re-rendering for nothing: an identical
      // anchor is a no-op, and so is one within a quarter second of the
      // current value, because the row renders whole seconds.
      //
      // What the tolerance does NOT defend against, contrary to the first
      // version of this comment: an elapsed-only heartbeat wandering by a few
      // milliseconds a tick. The run stream's own heartbeat sets `elapsedMs`
      // only when `startedAt` parsed, and the resolver prefers `startedAt`,
      // so `now - elapsed` is never the number this route produces. The guard
      // is for any OTHER producer of the same action -- a reattachment that
      // re-derives the anchor, a future feed with no `startedAt` -- and it is
      // cheap enough to keep for them.
      if (!state.chat.isRunningAgent) return state
      if (!Number.isFinite(action.startedAtMs)) return state
      const current = state.chat.runningStartedAtMs
      if (current !== null && Math.abs(action.startedAtMs - current) < STUDIO_CHAT_RUN_CLOCK_REANCHOR_TOLERANCE_MS) {
        return state
      }
      return { ...state, chat: { ...state.chat, runningStartedAtMs: action.startedAtMs } }
    }
    case "chat/resetRunningProgress":
      return {
        ...state,
        chat: {
          ...state.chat,
          runningStatusIndex: 0,
          runningStatusLabel: "",
          runningElapsedMs: 0,
        },
      }
    case "chat/setPendingPrompt":
      return {
        ...state,
        chat: {
          ...state.chat,
          pendingPrompt: action.prompt,
          // A new prompt starts a new run: the previous run's declared plan is stale,
          // so the run-plan HUD resets until the next plan_ready event arrives.
          plan: action.prompt ? createInitialStudioChatPlanState() : state.chat.plan,
        },
      }
    case "chat/setQueuedPrompts": {
      const known = state.chat.returnedMessageIds ?? []
      const returned = action.prompts.flatMap(({ queueDelivery }) =>
        queueDelivery?.state === "paused" && queueDelivery.returnedMessageId && !known.includes(queueDelivery.returnedMessageId)
          ? [queueDelivery.returnedMessageId] : [])
      return {
        ...state,
        chat: {
          ...state.chat,
          queuedPrompts: action.prompts,
          ...(returned.length ? {
            returnedMessageIds: [...known, ...returned],
            localEntries: state.chat.localEntries.filter((entry) => !returned.includes(entry.id)),
          } : {}),
        },
      }
    }
    case "chat/addQueuedPrompt":
      return {
        ...state,
        chat: {
          ...state.chat,
          queuedPrompts: [...state.chat.queuedPrompts, action.prompt],
        },
      }
    case "chat/addLocalEntries": {
      const localEntriesById = new Map<string, StudioChatRunLocalEntry>()
      for (const entry of [...state.chat.localEntries, ...action.entries]) {
        if (state.chat.returnedMessageIds?.includes(entry.id)) continue
        localEntriesById.set(entry.id, withCarriedSteerSegments(localEntriesById.get(entry.id), entry))
      }
      const deduplicatedEntries = Array.from(localEntriesById.values())
      const boundedEntries = deduplicatedEntries.slice(-40)
      for (let index = deduplicatedEntries.length - 1; index >= 0; index -= 1) {
        const latestUserEntry = deduplicatedEntries[index]
        if (latestUserEntry.role !== "user") continue
        if (!boundedEntries.some((entry) => entry.id === latestUserEntry.id)) {
          boundedEntries[0] = latestUserEntry
        }
        break
      }
      return {
        ...state,
        chat: {
          ...state.chat,
          localEntries: boundedEntries,
        },
      }
    }
    case "chat/appendLocalEntryBody":
      // Verbatim append. The item seam (paragraph break between two assistant
      // items of one run) is decided by the stream handler, which knows which
      // item each delta came from; this reducer only holds the bytes.
      // Agent D (5 Dec 2026, T03): an answer the run already finished holds
      // its final words; a fragment arriving after it ("TA" after "BETA")
      // would write them twice ("BETATA").
      return {
        ...state,
        chat: {
          ...state.chat,
          localEntries: state.chat.localEntries.map((entry) =>
            entry.id === action.entryId && entry.status !== "done"
              ? { ...entry, body: `${entry.body}${action.text}` }
              : entry,
          ),
        },
      }
    case "chat/replaceLocalEntryBody":
      return {
        ...state,
        chat: {
          ...state.chat,
          localEntries: state.chat.localEntries.map((entry) =>
            entry.id === action.entryId
              ? withCarriedSteerSegments(entry, { ...withoutSteerSegments(entry), body: action.text })
              : entry,
          ),
        },
      }
    case "chat/markLocalEntrySteerSegments":
      return {
        ...state,
        chat: {
          ...state.chat,
          localEntries: state.chat.localEntries.map((entry) =>
            entry.id === action.entryId && action.steerMessageIds.length > 0
              ? {
                ...entry,
                steerSegments: appendCodevalancheStudioSteerSegmentMarks(
                  entry.steerSegments,
                  action.steerMessageIds,
                  entry.body.length + action.skip,
                ),
              }
              : entry,
          ),
        },
      }
    case "chat/setLocalEntryStatus":
      return {
        ...state,
        chat: {
          ...state.chat,
          localEntries: state.chat.localEntries.map((entry) =>
            entry.id === action.entryId
              ? { ...entry, status: action.status }
              : entry,
          ),
        },
      }
    case "chat/removeLocalEntries": {
      const entryIds = new Set(action.entryIds)
      return {
        ...state,
        chat: {
          ...state.chat,
          localEntries: state.chat.localEntries.filter((entry) => !entryIds.has(entry.id)),
        },
      }
    }
    case "chat/planProposed":
      return {
        ...state,
        chat: {
          ...state.chat,
          plan: {
            status: "proposed",
            planId: action.planId,
            summary: action.summary,
            steps: action.steps,
            editedAt: null,
          },
        },
      }
    case "chat/planEdited":
      return state.chat.plan.status === "proposed"
        ? {
          ...state,
          chat: {
            ...state.chat,
            plan: {
              ...state.chat.plan,
              summary: action.summary,
              steps: action.steps,
              editedAt: action.editedAt,
            },
          },
        }
        : state
    case "chat/planApproved":
      return state.chat.plan.status === "proposed"
        ? { ...state, chat: { ...state.chat, plan: { ...state.chat.plan, status: "approved" } } }
        : state
    case "chat/planRunStarted":
      return state.chat.plan.status === "approved"
        ? { ...state, chat: { ...state.chat, plan: { ...state.chat.plan, status: "running" } } }
        : state
    case "chat/planRejected":
      return state.chat.plan.status === "proposed"
        ? { ...state, chat: { ...state.chat, plan: { ...state.chat.plan, status: "rejected" } } }
        : state
    case "chat/planReset":
      return {
        ...state,
        chat: {
          ...state.chat,
          plan: createInitialStudioChatPlanState(),
        },
      }
    case "chat/setAttachmentBatchId":
      return {
        ...state,
        chat: {
          ...state.chat,
          attachmentBatchId: action.batchId,
        },
      }
    case "chat/setPendingAttachments":
      return {
        ...state,
        chat: {
          ...state.chat,
          pendingChatAttachments: action.attachments,
        },
      }
    case "chat/addPendingAttachment":
      return {
        ...state,
        chat: {
          ...state.chat,
          pendingChatAttachments: [...state.chat.pendingChatAttachments, action.attachment],
        },
      }
    case "chat/updatePendingAttachment":
      return {
        ...state,
        chat: {
          ...state.chat,
          pendingChatAttachments: state.chat.pendingChatAttachments.map((attachment) =>
            attachment.localId === action.localId
              ? { ...attachment, ...action.patch }
              : attachment,
          ),
        },
      }
    case "chat/removePendingAttachment":
      return {
        ...state,
        chat: {
          ...state.chat,
          pendingChatAttachments: state.chat.pendingChatAttachments.filter(
            (attachment) => attachment.localId !== action.localId,
          ),
        },
      }
    case "chat/removePendingAttachments": {
      const removedIds = new Set(action.localIds)
      return {
        ...state,
        chat: {
          ...state.chat,
          pendingChatAttachments: state.chat.pendingChatAttachments.filter(
            (attachment) => !removedIds.has(attachment.localId),
          ),
        },
      }
    }
    case "chat/setLatestRun":
      return {
        ...state,
        chat: {
          ...state.chat,
          latestRun: action.run,
          // A terminal receipt received while this plan is actively running is
          // the only evidence that can bind the streamed plan to a completed
          // run. An abort/error has no receipt, so its provisional plan id stays
          // unbound and the HUD cannot mistake an older latestRun for success.
          plan: action.run && state.chat.isRunningAgent && state.chat.plan.steps.length > 0
            ? { ...state.chat.plan, planId: action.run.id }
            : state.chat.plan,
        },
      }
    case "chat/setCopiedMessageId":
      return {
        ...state,
        chat: {
          ...state.chat,
          copiedChatMessageId: action.messageId,
        },
      }
    case "chat/toggleChangedFiles":
      return {
        ...state,
        chat: {
          ...state.chat,
          collapsedChangedFilesByMessageId: {
            ...state.chat.collapsedChangedFilesByMessageId,
            [action.messageId]: !state.chat.collapsedChangedFilesByMessageId[action.messageId],
          },
        },
      }
    case "chat/setShowScrollToBottom":
      // Lot fidelity F-C (render churn): the scroll owner states this on every
      // decision -- each delta and each scroll event. An unchanged value is the
      // same state, so nothing that reads it renders again.
      if (state.chat.showScrollToBottom === action.show) return state
      return {
        ...state,
        chat: {
          ...state.chat,
          showScrollToBottom: action.show,
        },
      }
    case "chat/resetForWorkspace":
      return {
        ...state,
        chat: {
          ...state.chat,
          pendingPrompt: null,
          queuedPrompts: [],
          localEntries: [],
          plan: createInitialStudioChatPlanState(),
          runningStatusIndex: 0,
          runningStatusLabel: "",
          runningElapsedMs: 0,
        },
      }
    case "chat/replaceState":
      return {
        ...state,
        chat: action.chat,
      }
    default:
      return state
  }
}
