/**
 * Which models a connection's page lists, and in what order (Your AIs
 * redesign, owner 8 Nov 2026). One rule for every connection, never a list of
 * words in the UI:
 *
 * 1. Only chat models: an id with a word that names another kind of model
 *    (moderation, transcription, speech, realtime, embeddings, images, search,
 *    computer use) is not listed.
 * 2. Only models the provider still serves for chat today. For OpenAI ids
 *    (Codex subscription and OpenAI key alike) that is GPT 5.2 and newer
 *    without a retired variant, plus gpt-oss. Source: the official OpenAI
 *    models page, read 8 Nov 2026 (https://developers.openai.com/api/docs/models/all):
 *    current gpt-6.1 / 6 / 5.6 / 5.5 / 5.4 / 5.2 (+ pro, mini); deprecated
 *    gpt-5.4-nano, gpt-5.3-codex, gpt-5.1 and older, o-series, gpt-4.x.
 *    Other providers: their retired generations (Claude 1-3, Gemini 1 and 2.0).
 * 3. A dated snapshot (`gpt-5.4-2026-03-05`) belongs to its model: it is not a
 *    row of its own when the model is listed, and only the newest one stands
 *    for it when it is not.
 * 4. Newest first: by version (6.1 > 6 > 5.6 > 5.5 > 5.4 > 5.2), and within
 *    one version in the provider's own order. The catalog carries no release
 *    dates, so the version is the date.
 *
 * Models the person declared themselves are theirs and always stay, after the
 * provider's. Local models are never filtered: the person chose them.
 */

/** Words that name a model that is not for chat. Matched as whole parts of an id. */
const NOT_CHAT_WORDS: ReadonlySet<string> = new Set([
  "moderation", "transcribe", "transcription", "whisper", "tts", "speech", "audio", "realtime", "live", "voice",
  "embedding", "embeddings", "embed", "image", "images", "imagen", "dall", "veo", "sora",
  "search", "computer", "rerank", "ocr", "robotics", "lyria", "banana", "aqa",
])
/** Retirements in the November catalog describe only the generations reviewed then. */
const OPENAI_REVIEWED_GPT: readonly number[] = [6, 1]
const OPENAI_REVIEWED_O = 4
const OPENAI_RETIRED_VARIANTS: ReadonlySet<string> = new Set(["nano", "codex", "chat", "latest", "spark", "instruct", "preview", "turbo"])
/** The oldest OpenAI GPT generation still current. */
const OPENAI_OLDEST_CURRENT: readonly number[] = [5, 2]

const SNAPSHOT = /-(?:\d{4}-\d{2}-\d{2}|\d{8})$/u

type CodevalancheChatModelVerdict = "current" | "not_chat" | "retired"

/** `codex:gpt-6-sol` → `gpt-6-sol`. */
function bareCodevalancheModelId(modelId: string): string {
  return modelId.trim().replace(/^[a-z0-9-]+:(?=.)/iu, "").toLowerCase()
}

/** The model a dated snapshot belongs to: `gpt-5.4-2026-03-05` → `gpt-5.4`. */
function codevalancheModelSnapshotBase(modelId: string): string {
  return bareCodevalancheModelId(modelId).replace(SNAPSHOT, "")
}

function parts(bare: string): string[] {
  return bare.split(/[-_/:\s]+/u).filter(Boolean)
}

/** The model's generation: `gpt-6.1-sol` [6,1], `claude-opus-5-5` [5,5], `kimi-k3` [3], none → []. */
export function codevalancheModelVersion(modelId: string): number[] {
  const base = codevalancheModelSnapshotBase(modelId)
  const match = /(\d{1,3})(?:[.-](\d{1,2})(?!\d))?(?!\d)/u.exec(base)
  if (!match) return []
  return match[2] === undefined ? [Number(match[1])] : [Number(match[1]), Number(match[2])]
}

function compareVersions(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0)
    if (difference) return difference
  }
  return 0
}

function openAiVerdict(bare: string): CodevalancheChatModelVerdict | null {
  if (/^gpt-oss(?:-|$)/u.test(bare)) return "current"
  const reasoning = /^o(\d+)(?:-|$)/u.exec(bare)
  if (reasoning && Number(reasoning[1]) > OPENAI_REVIEWED_O) return "current"
  if (/^(?:o\d|chatgpt-|codex-|text-|davinci|babbage|curie|ada)/u.test(bare)) return "retired"
  const gpt = /^gpt-(\d+(?:\.\d+)?)[a-z]*(?:-(.*))?$/u.exec(bare)
  if (!gpt) return null
  const version = gpt[1]!.split(".").map(Number)
  if (compareVersions(version, OPENAI_OLDEST_CURRENT) < 0) return "retired"
  if (compareVersions(version, OPENAI_REVIEWED_GPT) > 0) return "current"
  return parts(gpt[2] ?? "").some(word => OPENAI_RETIRED_VARIANTS.has(word)) ? "retired" : "current"
}

/** Whether a connection's page lists this model. */
export function classifyCodevalancheChatModel(modelId: string): CodevalancheChatModelVerdict {
  const bare = codevalancheModelSnapshotBase(modelId)
  if (parts(bare).some(word => NOT_CHAT_WORDS.has(word))) return "not_chat"
  const openAi = openAiVerdict(bare)
  if (openAi) return openAi
  if (/^claude-(?:instant|[0-3](?:[-.]|$))/u.test(bare)) return "retired"
  if (/^gemini-(?:pro$|1(?:[.-]|$)|2\.0(?:-|$))/u.test(bare)) return "retired"
  return "current"
}

/**
 * The provider's rows the page lists, newest first. `own` rows (declared by
 * the person) are kept as they are, after the provider's; `filter: false`
 * (local models) only orders them.
 */
export function arrangeCodevalancheCurrentChatModels<T extends { readonly id: string }>(rows: readonly T[], options: {
  readonly filter: boolean
  readonly own?: (row: T) => boolean
}): T[] {
  const own = rows.filter(row => options.own?.(row) === true)
  const provider = rows.filter(row => options.own?.(row) !== true)
    .filter(row => !options.filter || classifyCodevalancheChatModel(row.id) === "current")
  // One row per model: the plain id wins over its snapshots, else the newest snapshot stands for it.
  const kept = new Map<string, T>()
  for (const row of provider) {
    const base = codevalancheModelSnapshotBase(row.id), current = kept.get(base)
    const plain = (candidate: T) => bareCodevalancheModelId(candidate.id) === base
    if (!current || !plain(current) && (plain(row) || bareCodevalancheModelId(row.id) > bareCodevalancheModelId(current.id))) kept.set(base, row)
  }
  const order = new Map(provider.map((row, index) => [row, index]))
  const sorted = [...kept.values()].sort((left, right) =>
    compareVersions(codevalancheModelVersion(right.id), codevalancheModelVersion(left.id)) || order.get(left)! - order.get(right)!)
  return [...sorted, ...own]
}
