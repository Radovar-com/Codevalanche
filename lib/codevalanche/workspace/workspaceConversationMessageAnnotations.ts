import { z } from "zod"
import { ProjectsAttentionMessageAnnotationSchema, type ProjectsAttentionMessageAnnotation } from "./workspaceProjectsAttentionMessageAnnotation.ts"

import {
  carryCodevalancheStudioSteerSegments,
  type CodevalancheStudioSteerSegmentMark,
} from "../../../app/studio/_components/containers/codevalancheStudioSteerSegments.ts"

/**
 * WHAT A STORED ROW KEEPS OF HOW IT WAS SHOWN (live register #86, #90, #75 and
 * #62; 11 Oct 2026). Every field is optional: a row written before them reads
 * back unchanged and is shown as it always was.
 *
 *  - `statusLabel` + `status`: a Studio annotation row's own label and end (the
 *    usage-limit notice, "Continued after your answer"). They lived only in the
 *    WebView, so the row reached disk when the conversation was next opened,
 *    minutes late, as a plain assistant row.
 *  - `steerSegments` + `steerSegmentLead`: where steered messages cut a run's
 *    answer (`codevalancheStudioSteerSegments.ts`). They lived only in memory,
 *    so after a reload the words the model wrote BEFORE a steer sat under it.
 *  - `promptOrigin`: who opened a turn. `harness_turn` is a native Claude turn;
 *    `projects` is verified project-agent input. Only the server stamps either.
 *  - `promptBodyKind`: an explicit server-owned synthetic opening. Historical
 *    rows without this mark keep their words, even when they match a fallback.
 *  - `queueRowId`: the queue row the prompt was before its run started. Only the
 *    native server stamps it; a row written before it has none.
 */
const CODEVALANCHE_CONVERSATION_MESSAGE_STEER_MARKS_MAX = 200
const CODEVALANCHE_CONVERSATION_MESSAGE_STATUS_LABEL_MAX = 120
export type CodevalancheConversationPromptOrigin = "harness_turn" | "projects"

const SteerSegmentMarkSchema = z.object({
  steerMessageId: z.string().min(1).max(400),
  at: z.number().int().nonnegative(),
}).strict()

/**
 * Shared by the stored row and the transcript entry built from it. A malformed
 * annotation is dropped, never a reason to refuse the row it rides on: the
 * words are what the conversation keeps first.
 */
export const CodevalancheConversationEntryAnnotationFields = {
  statusLabel: z.string().min(1).max(CODEVALANCHE_CONVERSATION_MESSAGE_STATUS_LABEL_MAX).optional().catch(undefined),
  steerSegments: z.array(SteerSegmentMarkSchema).max(CODEVALANCHE_CONVERSATION_MESSAGE_STEER_MARKS_MAX).optional().catch(undefined),
  steerSegmentLead: z.string().optional().catch(undefined),
  promptOrigin: z.enum(["harness_turn", "projects"]).optional().catch(undefined),
  promptBodyKind: z.literal("harness_turn_fallback").optional().catch(undefined),
  queueRowId: z.string().min(1).max(160).optional().catch(undefined),
  projectsAttentionBlock: ProjectsAttentionMessageAnnotationSchema.optional().catch(undefined),
}

/** The stored row's fields: the entry's, and the annotation's own end. */
export const CodevalancheConversationMessageAnnotationFields = {
  ...CodevalancheConversationEntryAnnotationFields,
  status: z.enum(["done", "error"]).optional().catch(undefined),
}

type SteerCut = {
  body: string
  steerSegments?: readonly CodevalancheStudioSteerSegmentMark[]
  steerSegmentLead?: string
}

/**
 * #75: two copies of one turn meet in the storage dedupe (the Studio's copy,
 * which knows where the steers cut the answer, and the server's, which owns the
 * turn). Whichever survives keeps the cut, as long as it is still true of the
 * survivor's own words (`carryCodevalancheStudioSteerSegments`); a cut that no
 * longer points at the same words is dropped and the answer is shown whole, as
 * before. A survivor's own cut always stands.
 */
function withCarriedConversationMessageSteerSegments<T extends SteerCut>(survivor: T, loser: SteerCut): T {
  if (survivor.steerSegments?.length || !loser.steerSegments?.length) return survivor
  const carried = carryCodevalancheStudioSteerSegments(loser, survivor.body)
  if (!carried) return survivor
  return {
    ...survivor,
    steerSegments: carried.steerSegments.map(({ steerMessageId, at }) => ({ steerMessageId, at })),
    ...(carried.steerSegmentLead ? { steerSegmentLead: carried.steerSegmentLead } : {}),
  }
}

type Labelled = { statusLabel?: string; status?: "done" | "error" }

/**
 * #75 and #90: what the copy of a turn that survives the storage dedupe keeps
 * of the copy it outranked or replaced (`rankCodevalancheConversationTurnCopy`).
 *  - The steer cut, always (`withCarriedConversationMessageSteerSegments`).
 *  - A Studio label ("Continued after your answer") while the turn is still the
 *    server's turn SO FAR: the run went on after the person answered, and a
 *    reload in that window shows it as the Studio did. The run's own end
 *    (`final`) is its answer and nothing else; the label is not carried there.
 * The survivor's own fields always stand.
 */
export function withCarriedConversationMessageAnnotations<T extends SteerCut & Labelled>(
  survivor: T,
  loser: SteerCut & Labelled,
  input: { final: boolean },
): T {
  const cut = withCarriedConversationMessageSteerSegments(survivor, loser)
  if (input.final || cut.statusLabel || !loser.statusLabel || !loser.status) return cut
  return { ...cut, statusLabel: loser.statusLabel, status: loser.status }
}

/** The same row compared for "was it written as given": the carried cut is not part of what was given. */
export function withoutConversationMessageSteerSegments<T extends SteerCut>(message: T): T {
  if (!("steerSegments" in message) && !("steerSegmentLead" in message)) return message
  const { steerSegments: _marks, steerSegmentLead: _lead, ...rest } = message
  return rest as T
}

type AnnotatedMessage = {
  statusLabel?: string
  status?: "done" | "error"
  steerSegments?: readonly CodevalancheStudioSteerSegmentMark[]
  steerSegmentLead?: string
  promptOrigin?: CodevalancheConversationPromptOrigin
  promptBodyKind?: "harness_turn_fallback"
  queueRowId?: string
  projectsAttentionBlock?: ProjectsAttentionMessageAnnotation
}

/** What a transcript entry carries of its stored row's annotations; nothing for a row without them. */
export function projectConversationMessageAnnotations(message: AnnotatedMessage): {
  statusLabel?: string
  steerSegments?: Array<{ steerMessageId: string; at: number }>
  steerSegmentLead?: string
  promptOrigin?: CodevalancheConversationPromptOrigin
  promptBodyKind?: "harness_turn_fallback"
  queueRowId?: string
  projectsAttentionBlock?: ProjectsAttentionMessageAnnotation
} {
  return {
    ...(message.statusLabel ? { statusLabel: message.statusLabel } : {}),
    ...(message.promptOrigin ? { promptOrigin: message.promptOrigin } : {}),
    ...(message.promptBodyKind ? { promptBodyKind: message.promptBodyKind } : {}),
    ...(message.queueRowId ? { queueRowId: message.queueRowId } : {}),
    ...(message.projectsAttentionBlock ? { projectsAttentionBlock: { ...message.projectsAttentionBlock } } : {}),
    ...(message.steerSegments?.length
      ? {
        steerSegments: message.steerSegments.map(({ steerMessageId, at }) => ({ steerMessageId, at })),
        ...(message.steerSegmentLead ? { steerSegmentLead: message.steerSegmentLead } : {}),
      }
      : {}),
  }
}

/**
 * An annotation row's verdict, read off its own end when nothing about a run
 * decides it (it carries no run: the usage-limit notice). A row a run decides
 * keeps the run's verdict.
 */
export function resolveConversationMessageAnnotationEntryStatus<S extends string>(
  resolved: S | "neutral",
  message: Pick<AnnotatedMessage, "status">,
): S | "neutral" | "success" | "blocked" {
  if (resolved !== "neutral" || !message.status) return resolved
  return message.status === "error" ? "blocked" : "success"
}

/**
 * #86: when the conversation last did something. A Studio annotation that
 * reached the server late (an outbox retry when the conversation is reopened)
 * is dated by its own time, so it can never claim to be newer than the turns
 * written after it; everything else is dated by the commit, as before (a
 * future-dated payload still cannot pin the conversation).
 */
export function resolveConversationMessageActivityAt(
  message: { createdAt: string; statusLabel?: string; runId?: string | null },
  now: string,
): string {
  if (!message.statusLabel || message.runId) return now
  const written = Date.parse(message.createdAt)
  return Number.isFinite(written) && written < Date.parse(now) ? new Date(written).toISOString() : now
}
