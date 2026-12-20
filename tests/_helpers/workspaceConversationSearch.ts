import { getEnvironment } from '../../lib/config/environment.ts'
// Server adapter for indexed whole-body conversation search.
// Authorization precedes the workspace-local derived index. Rust verifies the
// selected messages and builds their Unicode/UTF-16 original-text snippets;
// the index orders multi-token phrases ahead of scattered conjunctions.

import type { CodevalancheStageObserver } from "../../lib/runtime/codevalancheStageObservations.ts"
import type { SessionContext } from "../../lib/codevalanche/session/sessionTypes.ts"
import { resolveCodevalancheKernelHostPath } from "../../lib/desktop/codevalancheKernelHostPath.ts"
import { requestFromKernelHost } from "../../lib/desktop/codevalancheNativeKernelHostPool.ts"
import { readConversationSearchIndexPage, type ConversationSearchSources } from "../../lib/codevalanche/workspace/workspaceConversationSearchIndex.ts"
import { getCodevalancheWorkspace } from "../../lib/codevalanche/workspace/workspaceStore.ts"
import { normalizeConversationSearchNeedle, type CodevalancheWorkspaceConversationSearchHit, type CodevalancheWorkspaceConversationSearchPage } from "../../lib/codevalanche/workspace/workspaceConversationSearchText.ts"
import type { CodevalancheWorkspaceTenantContext } from "../../lib/codevalanche/workspace/workspaceTenantContext.ts"

const WORKSPACE_CONVERSATION_SEARCH_DEFAULT_LIMIT = 50
const WORKSPACE_CONVERSATION_SEARCH_MAX_LIMIT = 200

export type { CodevalancheWorkspaceConversationSearchHit, CodevalancheWorkspaceConversationSearchPage } from "../../lib/codevalanche/workspace/workspaceConversationSearchText.ts"

const CONVERSATION_SEARCH_CURSOR_PREFIX = "wcs1:"
const CONVERSATION_SEARCH_CURSOR_PAYLOAD_PATTERN = /^wcs1:(0|[1-9][0-9]{0,9})$/

/** Thrown when a caller presents a cursor that does not decode to a valid page. */
export class CodevalancheWorkspaceConversationSearchCursorError extends Error {
  constructor() {
    super("Invalid conversation search cursor.")
    this.name = "CodevalancheWorkspaceConversationSearchCursorError"
  }
}

class CodevalancheWorkspaceConversationSearchKernelError extends Error {
  readonly code:
    | "conversation_search_host_unavailable"
    | "conversation_search_failed"
    | "conversation_search_invalid_reply"

  constructor(code: CodevalancheWorkspaceConversationSearchKernelError["code"], message: string) {
    super(message)
    this.name = "CodevalancheWorkspaceConversationSearchKernelError"
    this.code = code
  }
}

function clampWorkspaceConversationSearchLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return WORKSPACE_CONVERSATION_SEARCH_DEFAULT_LIMIT
  }
  return Math.min(WORKSPACE_CONVERSATION_SEARCH_MAX_LIMIT, Math.max(1, Math.floor(limit)))
}

function encodeConversationSearchCursor(offset: number): string {
  if (!Number.isInteger(offset) || offset < 0) {
    throw new Error("Conversation search cursor offset must be a non-negative integer.")
  }
  return btoa(CONVERSATION_SEARCH_CURSOR_PREFIX + offset)
}

// The index rebuilds from these; it never imports them itself (see ConversationSearchSources).
// Loaded on the first search, as the index loaded them before.
async function loadConversationSearchSources(): Promise<ConversationSearchSources> {
  const messages = await import("../../lib/codevalanche/workspace/workspaceConversationMessages.ts")
  const { CodevalancheWorkspaceConversationsDocumentSchema } = await import("../../lib/codevalanche/workspace/workspaceConversations.ts")
  return {
    listMessages: messages.listWorkspaceConversationMessages,
    listAllMessages: messages.listAllWorkspaceConversationMessages,
    parseMessage: (value) => messages.CodevalancheWorkspaceConversationMessageSchema.parse(value),
    parseConversations: (value) => CodevalancheWorkspaceConversationsDocumentSchema.parse(value),
  }
}

export function decodeConversationSearchCursor(cursor: string): number | null {
  let payload: string
  try {
    payload = atob(cursor)
  } catch {
    return null
  }
  const match = CONVERSATION_SEARCH_CURSOR_PAYLOAD_PATTERN.exec(payload)
  if (!match) return null
  const offset = Number.parseInt(match[1], 10)
  return Number.isSafeInteger(offset) ? offset : null
}

/**
 * Searches the incremental workspace index. There is no
 * snippet/matching fallback for selected messages: absence, process failure, or a malformed reply is a
 * visible refusal rather than a second implementation answering silently.
 */
export async function searchWorkspaceConversationMessages(input: {
  workspaceId: string
  query: string
  limit?: number
  cursor?: string | null
  tenantContext?: CodevalancheWorkspaceTenantContext
  session?: SessionContext
  /** Test/operator override for selecting one exact native host binary. */
  env?: NodeJS.ProcessEnv
  repoRoot?: string
  observations?: CodevalancheStageObserver
}): Promise<CodevalancheWorkspaceConversationSearchPage> {
  const executeSearch = async () => {
    const limit = clampWorkspaceConversationSearchLimit(input.limit)
    let offset = 0
    if (typeof input.cursor === "string" && input.cursor.length > 0) {
      const decoded = decodeConversationSearchCursor(input.cursor)
      if (decoded === null) throw new CodevalancheWorkspaceConversationSearchCursorError()
      offset = decoded
    }

    const workspace = await getCodevalancheWorkspace(input.workspaceId, input)
    const readMessages = () => readConversationSearchIndexPage({
      workspaceId: workspace.id, workspaceRoot: workspace.rootDir, session: input.session, tenantContext: input.tenantContext,
      query: input.query, offset, limit, sources: loadConversationSearchSources,
    })
    const indexed = input.observations
      ? await input.observations.measureAsync("search:read-decode", readMessages, { describeResult: (page) => ({ itemCount: page.messages.length }) })
      : await readMessages()
    const messages = indexed.messages
    const resolveHost = () => resolveCodevalancheKernelHostPath({
      env: input.env ?? getEnvironment(),
      repoRoot: input.repoRoot ?? process.cwd(),
    })
    const hostPath = input.observations ? input.observations.measureSync("search:resolve-host", resolveHost) : resolveHost()
    if (!hostPath) {
      throw new CodevalancheWorkspaceConversationSearchKernelError(
        "conversation_search_host_unavailable",
        "Rust conversation search authority is unavailable; build codevalanche-native-host "
          + "or set CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH.",
      )
    }

    const page = await searchConversationMessagesWithHost({ hostPath, messages, query: input.query, offset: 0, limit, observations: input.observations })
    if (page.totalMatches !== messages.length) throw new CodevalancheWorkspaceConversationSearchKernelError(
      "conversation_search_invalid_reply", "Conversation search index disagreed with the Rust authority.",
    )
    const byId = new Map(page.results.map(hit => [JSON.stringify([hit.conversationId,hit.messageId]),hit]))
    const tokens = [...new Set(normalizeConversationSearchNeedle(input.query).split(/\s+/u).filter(Boolean))]
    const buildResponse = () => withConversationSearchHitOrigins({
      results: messages.map(message => {
        const hit = byId.get(JSON.stringify([message.conversationId,message.id]))!
        return tokens.length > 1 ? { ...hit, relevance: Number(normalizeConversationSearchNeedle(message.body).includes(tokens.join(" "))) } : hit
      }),
      totalMatches: indexed.totalMatches,
      nextCursor: offset + limit < indexed.totalMatches ? encodeConversationSearchCursor(offset + limit) : null,
    }, messages)
    return input.observations ? input.observations.measureSync("search:response", buildResponse, { describeResult: (result) => ({ itemCount: result.results.length }) }) : buildResponse()
  }
  return input.observations ? input.observations.measureAsync("search:end-to-end", executeSearch) : executeSearch()
}

/**
 * #62 (live register, 11 Oct 2026): a hit in a turn Claude Code started by
 * itself carries the row's stored `promptOrigin` (only the runtime writes it),
 * so the search list names that turn as the transcript does, never "You".
 * Rust matches the words; who opened the turn is read here, off the same rows.
 */
function withConversationSearchHitOrigins(
  page: CodevalancheWorkspaceConversationSearchPage,
  messages: ReadonlyArray<{ id: string; conversationId: string; role: string; promptOrigin?: import("../../lib/codevalanche/workspace/workspaceConversationMessageAnnotations.ts").CodevalancheConversationPromptOrigin }>,
): CodevalancheWorkspaceConversationSearchPage {
  const key = (conversationId: string, messageId: string) => `${conversationId}\u0000${messageId}`
  const internalPrompts = new Map(messages
    .filter((message) => message.role === "user" && message.promptOrigin)
    .map((message) => [key(message.conversationId, message.id), message.promptOrigin]))
  if (internalPrompts.size === 0) return page
  return {
    ...page,
    results: page.results.map((hit) =>
      hit.role === "user" && internalPrompts.has(key(hit.conversationId, hit.messageId)) ? { ...hit, promptOrigin: internalPrompts.get(key(hit.conversationId, hit.messageId)) } : hit),
  }
}

/** One native search request accepts at most this many messages (MAX_CONVERSATION_SEARCH_MESSAGES). */
const WORKSPACE_CONVERSATION_SEARCH_HOST_MESSAGE_LIMIT = 1_000

type ConversationSearchWireMessage = {
  id: string
  conversationId: string
  role: "user" | "assistant"
  createdAt: string
  title: string
  body: string
}

/**
 * A project that fits one native request is searched exactly as before. R14
 * preserves history past that bound, so a larger project is searched in
 * bounded chunks: Rust still matches, normalizes, quotes and orders each one,
 * and the chunk pages merge under Rust's own total order (newest createdAt,
 * then message id, then conversation id, each compared as UTF-8 bytes).
 */
export async function searchConversationMessagesWithHost(input: {
  hostPath: string
  messages: readonly ConversationSearchWireMessage[]
  query: string
  offset: number
  limit: number
  chunkSize?: number
  observations?: CodevalancheStageObserver
}): Promise<CodevalancheWorkspaceConversationSearchPage> {
  const executeHostPage = async () => {
    const chunkSize = input.chunkSize ?? WORKSPACE_CONVERSATION_SEARCH_HOST_MESSAGE_LIMIT
    const materialize = () => input.messages.map((message) => ({
      id: message.id,
      conversationId: message.conversationId,
      role: message.role,
      createdAt: message.createdAt,
      title: message.title,
      body: message.body,
    }))
    const messages = input.observations ? input.observations.measureSync("search:materialize-wire", materialize, { describeResult: (rows) => ({ itemCount: rows.length }) }) : materialize()
    if (messages.length <= chunkSize) {
      const page = await requestConversationSearchPage(input.hostPath, messages, input.query, input.offset, input.limit, input.observations)
      return {
        results: page.results,
        nextCursor: page.nextOffset === null ? null : encodeConversationSearchCursor(page.nextOffset),
        totalMatches: page.totalMatches,
      }
    }
    const wanted = input.offset + input.limit
    const hits: CodevalancheWorkspaceConversationSearchHit[] = []
    let totalMatches = 0
    for (let start = 0; start < messages.length; start += chunkSize) {
      const chunk = messages.slice(start, start + chunkSize)
      let received = 0
      let chunkMatches = 0
      do {
        const page = await requestConversationSearchPage(
          input.hostPath, chunk, input.query, received, Math.min(WORKSPACE_CONVERSATION_SEARCH_MAX_LIMIT, wanted - received), input.observations,
        )
        chunkMatches = page.totalMatches
        hits.push(...page.results)
        received += page.results.length
        // A reply that advances nothing cannot be paged further.
        if (page.results.length === 0) break
      } while (received < Math.min(wanted, chunkMatches))
      totalMatches += chunkMatches
    }
    if (input.observations) input.observations.measureSync("search:merge-sort", () => hits.sort(compareConversationSearchHits))
    else hits.sort(compareConversationSearchHits)
    const nextOffset = wanted < totalMatches ? wanted : null
    return {
      results: hits.slice(input.offset, wanted),
      nextCursor: nextOffset === null ? null : encodeConversationSearchCursor(nextOffset),
      totalMatches,
    }
  }
  return input.observations ? input.observations.measureAsync("search:host-page", executeHostPage) : executeHostPage()
}

function compareConversationSearchHits(
  left: CodevalancheWorkspaceConversationSearchHit,
  right: CodevalancheWorkspaceConversationSearchHit,
) {
  const bytes = (value: string) => Buffer.from(value, "utf8")
  return Buffer.compare(bytes(right.createdAt), bytes(left.createdAt))
    || Buffer.compare(bytes(left.messageId), bytes(right.messageId))
    || Buffer.compare(bytes(left.conversationId), bytes(right.conversationId))
}

async function requestConversationSearchPage(
  hostPath: string,
  messages: readonly ConversationSearchWireMessage[],
  query: string,
  offset: number,
  limit: number,
  observations?: CodevalancheStageObserver,
) {
  let reply: Record<string, unknown>
  try {
    const request = () => requestFromKernelHost({
      executablePath: hostPath,
      capabilities: ["index_read"],
      timeoutMs: 60_000,
      request: {
        type: "indexConversationSearch",
        messages,
        query,
        offset,
        limit,
      },
    })
    reply = observations ? await observations.measureAsync("search:transport-native", request) : await request()
  } catch (error) {
    throw new CodevalancheWorkspaceConversationSearchKernelError(
      "conversation_search_failed",
      "Rust conversation search refused: "
        + (error instanceof Error ? error.message : String(error)),
    )
  }

  const validateReply = () => {
    if (reply.result !== "conversationSearch") {
      throw invalidReply("expected conversationSearch, received " + String(reply.result))
    }
    const results = Array.isArray(reply.results) && reply.results.every(isConversationSearchHit)
      ? reply.results
      : null
    const totalMatches = reply.totalMatches
    const nextOffset = reply.nextOffset
    if (
      results === null
      || !Number.isSafeInteger(totalMatches)
      || (totalMatches as number) < 0
    ) {
      throw invalidReply("conversationSearch page fields were malformed")
    }
    const total = totalMatches as number
    const expectedResultCount = Math.min(limit, Math.max(0, total - offset))
    const expectedNextOffset = offset + limit < total ? offset + limit : null
    const nextOffsetIsValid = expectedNextOffset === null
      ? nextOffset === undefined || nextOffset === null
      : nextOffset === expectedNextOffset
    if (results.length !== expectedResultCount || !nextOffsetIsValid) {
      throw invalidReply("conversationSearch pagination metadata was inconsistent")
    }

    return {
      results: results as CodevalancheWorkspaceConversationSearchHit[],
      nextOffset: typeof nextOffset === "number" ? nextOffset : null,
      totalMatches: total,
    }
  }
  return observations ? observations.measureSync("search:validate-reply", validateReply, { describeResult: (page) => ({ itemCount: page.results.length }) }) : validateReply()
}

function invalidReply(detail: string) {
  return new CodevalancheWorkspaceConversationSearchKernelError(
    "conversation_search_invalid_reply",
    "Rust conversation search returned an invalid reply: " + detail,
  )
}

function isConversationSearchHit(value: unknown): value is CodevalancheWorkspaceConversationSearchHit {
  if (!value || typeof value !== "object") return false
  const hit = value as Record<string, unknown>
  const start = hit.snippetMatchStart
  const length = hit.snippetMatchLength
  return typeof hit.conversationId === "string"
    && typeof hit.messageId === "string"
    && (hit.role === "user" || hit.role === "assistant")
    && typeof hit.createdAt === "string"
    && typeof hit.snippet === "string"
    && Number.isSafeInteger(start)
    && (start as number) >= 0
    && Number.isSafeInteger(length)
    && (length as number) >= 0
    && (start as number) + (length as number) <= hit.snippet.length
}
