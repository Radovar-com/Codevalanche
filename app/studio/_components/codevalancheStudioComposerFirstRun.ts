/**
 * Two small composer rules for a person's first minutes (R3, 25 Sep 2026).
 *
 * 1. ONE PRESS SENDS (R3 F7). The start screen's Send and the setup guide's
 *    "Start this task" both put the text in a new conversation's composer and
 *    navigate there — and then the person had to press Send a second time,
 *    because nothing carried the intent across the navigation. The composer
 *    shares one expiring intent between the start screen and folder adoption.
 *    Only adoption carries an execution context. Both require:
 *
 *      - the exact text, so only that text is ever sent — a person who edits
 *        it first gets a composer that waits for them;
 *      - the conversation, so the token cannot fire in another thread of the
 *        same project;
 *      - an expiry, so a send that could not happen then (no model yet) never
 *        fires minutes later when a model appears.
 *
 *    The composer consumes the token once its OWN submit gate opens — the same
 *    gate the Send button reads — and never re-sends on reload.
 *
 * 2. SAY WHY SEND IS OFF (R3 F4). With no model able to run, the composer
 *    showed a disabled Send and nothing else: the "why" notice only rendered
 *    when a model WAS selected. `resolveCodevalancheStudioComposerNoModelNotice`
 *    answers the missing case, and only that case — while the list is still
 *    loading, or while any model could run, it says nothing.
 *
 * Keep the reader dependency-free for the mounted chat panel module maps.
 */
import type { CodevalancheComposerExecutionContext } from "../../../lib/codevalanche/workspace/workspaceExecutionContext.ts"
import type { CodevalancheModelChoice } from "../../../lib/ai/codevalancheProviderContracts.ts"

export type CodevalancheStudioFirstRunModelBinding = {
  readonly modelId: string
  readonly modelChoice: CodevalancheModelChoice
  /** Host-issued world token; absent only on legacy non-onboarding tokens. */
  readonly catalogGeneration?: string
}

/** Descriptive identity only; the composer's existing readiness and server grant authority. */
function readModelBinding(value: unknown): CodevalancheStudioFirstRunModelBinding | null {
  if (!value || typeof value !== "object") return null
  const binding = value as CodevalancheStudioFirstRunModelBinding
  const choice = binding.modelChoice
  if (typeof binding.modelId !== "string" || !binding.modelId.trim() || !choice || typeof choice !== "object") return null
  if (![choice.driverId, choice.modelId, choice.connectionId].every((part) => typeof part === "string" && part.trim().length > 0)) return null
  if (choice.harnessId !== undefined && (typeof choice.harnessId !== "string" || !choice.harnessId)) return null
  if (choice.harnessConnectionId !== undefined && (typeof choice.harnessConnectionId !== "string" || !choice.harnessConnectionId)) return null
  if (binding.catalogGeneration !== undefined && (typeof binding.catalogGeneration !== "string" || !binding.catalogGeneration)) return null
  return binding
}

export function isSameCodevalancheStudioFirstRunModelBinding(
  expected: CodevalancheStudioFirstRunModelBinding,
  actual: CodevalancheStudioFirstRunModelBinding | null | undefined,
): boolean {
  return Boolean(actual && expected.modelId === actual.modelId
    && expected.modelChoice.driverId === actual.modelChoice.driverId
    && expected.modelChoice.modelId === actual.modelChoice.modelId
    && expected.modelChoice.connectionId === actual.modelChoice.connectionId
    && expected.modelChoice.harnessId === actual.modelChoice.harnessId
    && expected.modelChoice.harnessConnectionId === actual.modelChoice.harnessConnectionId)
    && (expected.catalogGeneration === undefined || expected.catalogGeneration === actual?.catalogGeneration)
}

export const CODEVALANCHE_STUDIO_COMPOSER_SEND_ON_OPEN_CONSUMED_EVENT = "codevalanche-studio-composer-send-on-open-consumed"

export const CODEVALANCHE_STUDIO_COMPOSER_SUBMIT_AFTER_ADOPT_KEY = "codevalanche-studio:submit-after-adopt"

/** Long enough for a new composer to load its models; short enough to never surprise. */
const CODEVALANCHE_STUDIO_COMPOSER_SEND_ON_OPEN_TTL_MS = 90_000

type SendSource =
  | { readonly kind: "adopt"; readonly executionContext: CodevalancheComposerExecutionContext; readonly modelBinding?: never }
  | { readonly kind?: never; readonly executionContext?: never; readonly modelBinding?: CodevalancheStudioFirstRunModelBinding }

export type CodevalancheStudioComposerSendOnOpenToken = SendSource & {
  readonly workspaceId: string
  readonly conversationId: string
  readonly prompt: string
  readonly expiresAtMs: number
}

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">
const key = CODEVALANCHE_STUDIO_COMPOSER_SUBMIT_AFTER_ADOPT_KEY
// A denied write can leave an older intent in the slot. Keep it inert across
// component remounts until an explicit Send successfully replaces it.
const refused = new WeakSet<StorageLike>()

function validCheckout(value: unknown): value is CodevalancheComposerExecutionContext {
  const checkout = value as CodevalancheComposerExecutionContext | null
  const path = (s: unknown) => typeof s === "string" && s.trim().length > 0 && s.length <= 4096
  if (!checkout || Object.keys(checkout).length !== 2 || !Array.isArray(checkout.additionalFolderPaths) || checkout.additionalFolderPaths.length > 32
    || !checkout.additionalFolderPaths.every(path)) return false
  const env = checkout.environment
  if (env === null) return true
  if (env?.kind === "existing-worktree") return Object.keys(env).length === 2 && path(env.path)
  return env?.kind === "new-worktree" && Object.keys(env).length === 3
    && path(env.branch) && env.branch.length <= 256 && path(env.startPoint) && env.startPoint.length <= 256
}

/** Publish the exact text and its source together, or leave the draft manual. */
export function armCodevalancheStudioComposerSendOnOpen(input: SendSource & {
  readonly storage: StorageLike | null
  readonly workspaceId: string
  readonly conversationId: string
  readonly prompt: string
  readonly nowMs: number
}): boolean {
  const { storage, nowMs, workspaceId, conversationId, prompt, kind, executionContext, modelBinding } = input
  if (!storage || !workspaceId || !conversationId || !prompt.trim() || !Number.isFinite(nowMs)) return false
  if (modelBinding !== undefined && !readModelBinding(modelBinding)) return false
  if (kind === "adopt" && !validCheckout(executionContext)) return false
  try {
    storage.setItem(key, JSON.stringify({
      workspaceId, conversationId, prompt, kind, executionContext, modelBinding,
      expiresAtMs: nowMs + CODEVALANCHE_STUDIO_COMPOSER_SEND_ON_OPEN_TTL_MS,
    }))
    refused.delete(storage)
    return true
  } catch {
    refused.add(storage)
    return false
  }
}

/** A bare workspace id has no destination, text, expiry or checkout proof. */
export function readCodevalancheStudioComposerSendOnOpenToken(
  raw: string | null | undefined,
): CodevalancheStudioComposerSendOnOpenToken | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const { workspaceId, conversationId, prompt, expiresAtMs, kind, executionContext } = parsed
    if (typeof workspaceId !== "string" || !workspaceId || typeof conversationId !== "string" || !conversationId
      || typeof prompt !== "string" || !prompt.trim() || typeof expiresAtMs !== "number" || !Number.isFinite(expiresAtMs)) return null
    const intent = { workspaceId, conversationId, prompt, expiresAtMs }
    if (kind === "adopt") {
      return parsed.modelBinding === undefined && validCheckout(executionContext) ? { ...intent, kind, executionContext } : null
    }
    if (kind !== undefined || executionContext !== undefined) return null
    if (parsed.modelBinding === undefined) return intent
    const modelBinding = readModelBinding(parsed.modelBinding)
    return modelBinding ? { ...intent, modelBinding } : null
  } catch {
    return null
  }
}

/** Pair the decision with the exact bytes it can consume, including after a remount. */
export function pendingCodevalancheStudioComposerSendOnOpen(storage: StorageLike, slot: typeof key) {
  if (refused.has(storage)) return null
  try {
    const raw = storage.getItem(slot)
    const token = readCodevalancheStudioComposerSendOnOpenToken(raw)
    return raw && token ? { token, consume: () => consume(storage, raw) } : null
  } catch {
    refused.add(storage)
    return null
  }
}

/** A cleanup retry never grants permission to send. */
function consume(storage: StorageLike, raw: string): boolean {
  if (refused.has(storage)) return false
  try {
    if (storage.getItem(key) !== raw) return false
    storage.removeItem(key)
    if (storage.getItem(key) === null) return true
    refused.add(storage)
    return false
  } catch {
    refused.add(storage)
    try {
      if (storage.getItem(key) === raw) {
        storage.setItem(key, "")
        storage.removeItem(key)
      }
    } catch {
      return false
    }
    return false
  }
}

export type CodevalancheStudioComposerSendOnOpenDecision =
  /** Not for this composer: leave the token where it is. */
  | "ignore"
  /** For this composer, but not yet: the gate is shut or the text has not landed. */
  | "wait"
  /** Remove the token and do nothing: it expired, or the person changed the text. */
  | "discard"
  /** Remove the token, then submit the form. */
  | "send"

export function decideCodevalancheStudioComposerSendOnOpen(input: {
  readonly token: CodevalancheStudioComposerSendOnOpenToken | null
  readonly workspaceId: string | null
  readonly conversationId: string | null
  /** The textarea's live value. */
  readonly body: string
  /** The composer's own submit gate for that body. */
  readonly canSubmit: boolean
  readonly nowMs: number
  readonly modelBinding?: CodevalancheStudioFirstRunModelBinding | null
  readonly bindingLoading?: boolean
}): CodevalancheStudioComposerSendOnOpenDecision {
  const token = input.token
  if (!token || !input.workspaceId || token.workspaceId !== input.workspaceId) return "ignore"
  if (token.conversationId !== input.conversationId) return "ignore"
  if (input.nowMs >= token.expiresAtMs) return "discard"
  // The draft restores a beat after the composer mounts: an empty box is
  // "not yet", while different text means the person has taken over.
  if (input.body.length === 0) return "wait"
  if (input.body !== token.prompt) return "discard"
  if (token.modelBinding && input.bindingLoading) return "wait"
  if (token.modelBinding && !isSameCodevalancheStudioFirstRunModelBinding(token.modelBinding, input.modelBinding)) return "discard"
  return input.canSubmit ? "send" : "wait"
}

/**
 * What the composer says when no model can run and none is selected.
 * `connect` sends the person to the setup guide's "Connect your AI" step.
 */
export function resolveCodevalancheStudioComposerNoModelNotice(input: {
  readonly readOnly: boolean
  /**
   * The models list has not given a live answer yet — still loading, or
   * showing a fallback after a failed read. Neither is "nothing is connected".
   */
  readonly loading: boolean
  /** A model is selected: its own notice (or none, if it runs) covers it. */
  readonly hasSelectedModel: boolean
  /** Whether any listed model could run right now. */
  readonly anyRunnable: boolean
}): "connect" | null {
  if (input.readOnly || input.loading || input.hasSelectedModel || input.anyRunnable) return null
  return "connect"
}

/** The walk's own open event, spelled here so the composer need not import the walk. */
export { CODEVALANCHE_STUDIO_OPEN_SETUP_GUIDE_EVENT } from "./codevalancheStudioNavigationEvents.ts"
