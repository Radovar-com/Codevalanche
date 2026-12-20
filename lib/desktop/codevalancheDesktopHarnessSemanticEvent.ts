export const CODEVALANCHE_HARNESS_SEMANTIC_EVENT_SCHEMA = "codevalanche.harness_semantic_event.v1" as const

type CodevalancheHarnessSemanticEvent = {
  readonly schema: typeof CODEVALANCHE_HARNESS_SEMANTIC_EVENT_SCHEMA
  readonly harnessId: string
  readonly eventType: string
  /** Exact adapter input. Presentation code must never rewrite this payload. */
  readonly raw: unknown
  readonly presentation:
    | { readonly kind: "known"; readonly component: CodevalancheHarnessSemanticComponent; readonly label: string }
    | { readonly kind: "generic"; readonly component: "generic_event"; readonly label: string }
  readonly links: readonly CodevalancheHarnessSemanticLink[]
}

type CodevalancheHarnessSemanticComponent =
  | "lifecycle"
  | "message"
  | "reasoning"
  | "command"
  | "file_change"
  | "tool"
  | "web_search"
  | "plan"
  | "error"
  /** Lot D — D3 (Q76): a delegated agent, or the parent's call about one. */
  | "subagent"
  /** #200: an image the model generated, or one it looked at. */
  | "image"

type CodevalancheHarnessSemanticLink = {
  readonly url: string
  readonly kind: "github" | "web"
  readonly label: string
  readonly icon: "github" | "link"
}

const CODEX_EVENT_COMPONENTS: Readonly<Record<string, CodevalancheHarnessSemanticComponent>> = {
  "thread.started": "lifecycle",
  "turn.started": "lifecycle",
  "turn.completed": "lifecycle",
  "turn.failed": "error",
  "error": "error",
  "item:agent_message": "message",
  "item:command_execution": "command",
  "item:file_change": "file_change",
  "item:mcp_tool_call": "tool",
  "item:web_search": "web_search",
  "item:todo_list": "plan",
  "item:error": "error",
  "thread/started": "lifecycle",
  "turn/started": "lifecycle",
  "turn/completed": "lifecycle",
  "item:agentMessage": "message",
  "item:reasoning": "reasoning",
  "item:commandExecution": "command",
  "item:fileChange": "file_change",
  "item:mcpToolCall": "tool",
  "item:webSearch": "web_search",
  "item:plan": "plan",
  // Lot D — D3 (Q76): were "New codex event: item/started". A subagent's
  // start and end, and the parent's spawn/wait calls about it.
  "item:subAgentActivity": "subagent",
  "item:collabAgentToolCall": "subagent",
  // #200 (13 Oct 2026): were "New codex event: item/completed". An image the
  // model generated (`imageGeneration`), and a local image it looked at
  // (`imageView`, `{ id, path }`).
  "item:imageGeneration": "image",
  "item:imageView": "image",
}

export function projectCodevalancheHarnessSemanticEvent(input: {
  readonly harnessId: string
  readonly raw: unknown
}): CodevalancheHarnessSemanticEvent {
  const eventType = readEventType(input.raw)
  const component = input.harnessId === "codex"
    ? CODEX_EVENT_COMPONENTS[readCodexSemanticKey(input.raw, eventType)]
    : undefined
  return {
    schema: CODEVALANCHE_HARNESS_SEMANTIC_EVENT_SCHEMA,
    harnessId: input.harnessId,
    eventType,
    raw: input.raw,
    presentation: component
      ? { kind: "known", component, label: formatKnownLabel(eventType, component) }
      : {
          kind: "generic",
          component: "generic_event",
          label: eventType === "unknown"
            ? `New event from ${input.harnessId}`
            : `New ${input.harnessId} event: ${eventType}`,
        },
    links: collectExplicitLinks(input.raw),
  }
}

/**
 * #200 (13 Oct 2026): AN IMAGE CODEX GENERATED, KEPT ONCE, BY REFERENCE.
 *
 * Codex sends the picture inside its `imageGeneration` item as base64
 * (`result`, 3.26 MB on the owner's turn), and the run journaled it whole while
 * the conversation showed only text. The output batch now keeps the bytes as
 * one file in the app's own data folder and writes this reference where they
 * were (`CODEVALANCHE_GENERATED_IMAGE_REF_KEY`): the id the app minted (the
 * bytes' sha256), their type, size and hash. A picture the app refused to keep
 * carries `{ refused }` instead. A journal written before still has `result`
 * inline; the reader reports it, and the turn's writer keeps it then.
 *
 * Pure and client-safe: the live conversation reads the same lines.
 */
export const CODEVALANCHE_GENERATED_IMAGE_REF_KEY = "codevalancheGeneratedImage" as const

export type CodevalancheGeneratedImageMimeType = "image/png" | "image/jpeg" | "image/webp"

export type CodevalancheGeneratedImageRef = {
  /** Minted by the app: the sha256 of the bytes, lowercase hex. Never a path. */
  readonly id: string
  readonly mimeType: CodevalancheGeneratedImageMimeType
  readonly sizeBytes: number
  readonly sha256: string
}

export type CodevalancheGeneratedImageItem = {
  readonly itemId: string
  /** `unavailable`: Codex said it finished, and there is no picture the app can show. */
  readonly status: "in_progress" | "completed" | "failed" | "unavailable"
  readonly image: CodevalancheGeneratedImageRef | null
  /** A journal from before #200: the base64 Codex sent, still inline. Server readers only. */
  readonly inlineResult: string | null
}

const GENERATED_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set<CodevalancheGeneratedImageMimeType>(["image/png", "image/jpeg", "image/webp"])
const GENERATED_IMAGE_SEMANTIC_PREFIX = `{"schema":"${CODEVALANCHE_HARNESS_SEMANTIC_EVENT_SCHEMA}","harnessId":"codex"`

function isCodevalancheGeneratedImageId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value)
}

function readCodevalancheGeneratedImageRef(value: unknown): CodevalancheGeneratedImageRef | null {
  if (!isRecord(value) || !isCodevalancheGeneratedImageId(value.id) || value.sha256 !== value.id) return null
  if (typeof value.mimeType !== "string" || !GENERATED_IMAGE_MIME_TYPES.has(value.mimeType)) return null
  if (typeof value.sizeBytes !== "number" || !Number.isSafeInteger(value.sizeBytes) || value.sizeBytes <= 0) return null
  return { id: value.id, mimeType: value.mimeType as CodevalancheGeneratedImageMimeType, sizeBytes: value.sizeBytes, sha256: value.sha256 }
}

/** The name a kept picture is shown and downloaded under; the server's turn writer and the live turn agree on it. */
export function formatCodevalancheGeneratedImageFileName(ref: Pick<CodevalancheGeneratedImageRef, "id" | "mimeType">): string {
  const extension = ref.mimeType === "image/jpeg" ? ".jpg" : ref.mimeType === "image/webp" ? ".webp" : ".png"
  return `generated-image-${ref.id.slice(0, 12)}${extension}`
}

export function isCodevalancheGeneratedImageItemType(value: unknown): boolean {
  return typeof value === "string" && value.replace(/[_-]/gu, "").toLowerCase() === "imagegeneration"
}

/** One Codex `item/started` / `item/completed` item; null when it is not a generated image. */
function readCodevalancheGeneratedImageItem(eventType: string, item: unknown): CodevalancheGeneratedImageItem | null {
  if (!isRecord(item) || !isCodevalancheGeneratedImageItemType(item.type)) return null
  const itemId = typeof item.id === "string" ? item.id.trim() : ""
  if (!itemId || itemId.length > 200) return null
  const image = readCodevalancheGeneratedImageRef(item[CODEVALANCHE_GENERATED_IMAGE_REF_KEY])
  const inlineResult = !image && typeof item.result === "string" && item.result ? item.result : null
  const status = typeof item.status === "string" ? item.status.replace(/[_\s-]/gu, "").toLowerCase() : ""
  const failure = item.failure
  const failed = ["failed", "error", "cancelled", "canceled", "incomplete"].includes(status)
    || (typeof failure === "string" ? failure.trim() !== "" : failure !== null && failure !== undefined && failure !== false)
  const completed = eventType === "item/completed" || eventType === "item.completed" || status === "completed"
  return {
    itemId,
    status: failed ? "failed" : !completed ? "in_progress" : image || inlineResult ? "completed" : "unavailable",
    image: failed ? null : image,
    inlineResult: failed ? null : inlineResult,
  }
}

/**
 * The same, from one journal line (an `evidence.added` stream_json content).
 * Every other line costs one substring check: nothing is parsed unless the
 * line is a Codex semantic event that names a generated image.
 */
export function readCodevalancheGeneratedImageEvidence(content: string): CodevalancheGeneratedImageItem | null {
  if (!content.startsWith(GENERATED_IMAGE_SEMANTIC_PREFIX) || !/"type":"image_?generation"/iu.test(content)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    return null
  }
  const raw = isRecord(parsed) && isRecord(parsed.raw) ? parsed.raw : null
  const eventType = raw && typeof raw.type === "string" ? raw.type : ""
  if (eventType !== "item/started" && eventType !== "item/completed") return null
  return readCodevalancheGeneratedImageItem(eventType, raw!.item)
}

function readEventType(raw: unknown): string {
  if (!isRecord(raw) || typeof raw.type !== "string" || !raw.type.trim()) return "unknown"
  return raw.type.trim()
}

function readCodexSemanticKey(raw: unknown, eventType: string): string {
  if ((!eventType.startsWith("item.") && !eventType.startsWith("item/")) || !isRecord(raw) || !isRecord(raw.item)) return eventType
  const itemType = typeof raw.item.type === "string" ? raw.item.type.trim() : "unknown"
  return `item:${itemType || "unknown"}`
}

function formatKnownLabel(eventType: string, component: CodevalancheHarnessSemanticComponent): string {
  if (component === "error") return `Harness error · ${eventType}`
  return `${component.replace(/_/g, " ")} · ${eventType}`
}

function collectExplicitLinks(raw: unknown): CodevalancheHarnessSemanticLink[] {
  const links: CodevalancheHarnessSemanticLink[] = []
  const seen = new Set<string>()
  const visit = (value: unknown, depth: number) => {
    if (depth > 4 || links.length >= 16 || !isRecord(value)) return
    for (const [key, entry] of Object.entries(value)) {
      if (["url", "html_url", "web_url"].includes(key) && typeof entry === "string") {
        const link = parseExplicitLink(entry)
        if (link && !seen.has(link.url)) {
          seen.add(link.url)
          links.push(link)
        }
      } else if (Array.isArray(entry)) {
        for (const child of entry.slice(0, 32)) visit(child, depth + 1)
      } else {
        visit(entry, depth + 1)
      }
    }
  }
  visit(raw, 0)
  return links
}

function parseExplicitLink(value: string): CodevalancheHarnessSemanticLink | null {
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null
    const github = parsed.hostname.toLowerCase() === "github.com"
    return {
      url: parsed.toString(),
      kind: github ? "github" : "web",
      label: github ? "Open on GitHub" : "Open link",
      icon: github ? "github" : "link",
    }
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
