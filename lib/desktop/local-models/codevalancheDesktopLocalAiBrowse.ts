import { createCodevalancheOutboundFetch } from "../../runtime/codevalancheOutboundHttpClient.ts"
import { CODEVALANCHE_ENGINE_SUPPORTED_ARCHITECTURES } from "./codevalancheDesktopManagedLocalEngineSupportedArchitectures.ts"
import {
  estimateCodevalancheDesktopLocalAiFit,
  pickCodevalancheDesktopLocalAiRecommendedQuant,
  type CodevalancheDesktopLocalAiFitVerdict,
} from "./codevalancheDesktopLocalAiFit.ts"
import type { CodevalancheDesktopHardwareFingerprint } from "../codevalancheDesktopHardwareFingerprint.ts"

/**
 * Model discovery over the public Hugging Face Hub API (LM Studio parity,
 * 20260829, design doc LOCAL-AI-LMSTUDIO-PARITY-20260829-RO.md §1.4).
 *
 * The reference experience is LM Studio's Discover page: a curated staff-picks
 * list when the search box is empty, live Hub search when it is not, and a
 * detail pane whose Download Options enumerate the repo's GGUF quants with
 * per-quant hardware verdicts. LM Studio reaches the Hub through its own
 * proxy (`search.lmstudio.ai/v1/hf-proxy`); Codevalanche calls the SAME
 * underlying public API directly, server-side, through the governed
 * `remote_api` outbound door — no third-party proxy in the trust path.
 *
 * Everything network-shaped is injectable and every normalization is a pure
 * exported function, so the contract tests never open a socket.
 */

export type CodevalancheDesktopLocalAiBrowseSort = "best" | "downloads" | "updated"

export type CodevalancheDesktopLocalAiBrowseSearchRow = {
  readonly repoId: string
  readonly publisher: string
  readonly name: string
  readonly downloads: number
  readonly likes: number
  readonly updatedAt: string | null
  readonly staffPick: boolean
  /** A recent community GGUF release listed beside the pins (not a pick). */
  readonly fresh?: boolean
  /** Known only where the row was read from the repo's own record (picks, new releases). */
  readonly capabilities?: readonly CodevalancheDesktopLocalAiBrowseCapability[]
  readonly blurb: string | null
}

type CodevalancheDesktopLocalAiBrowseQuantOption = {
  readonly file: string
  readonly quant: string
  readonly sizeBytes: number
  /** Hex sha256 from the repo's Git-LFS record; absent for non-LFS files. */
  readonly sha256: string | null
  /** Every part of a split GGUF set, first part first (bug 11); absent for one file. */
  readonly parts?: readonly { readonly file: string; readonly sizeBytes: number; readonly sha256: string }[]
  readonly fit: CodevalancheDesktopLocalAiFitVerdict
  readonly recommended: boolean
}

export type CodevalancheDesktopLocalAiBrowseCapability = "vision" | "tools" | "reasoning" | "embedding"

export type CodevalancheDesktopLocalAiBrowseDetail = {
  readonly repoId: string
  readonly publisher: string
  readonly name: string
  readonly downloads: number
  readonly likes: number
  readonly updatedAt: string | null
  /** The immutable commit `main` pointed at when this detail was read. */
  readonly revision: string | null
  readonly licenseId: string | null
  readonly licenseLink: string | null
  readonly architecture: string | null
  readonly architectureRunnable: boolean
  readonly contextLength: number | null
  readonly parametersLabel: string | null
  readonly capabilities: readonly CodevalancheDesktopLocalAiBrowseCapability[]
  readonly quants: readonly CodevalancheDesktopLocalAiBrowseQuantOption[]
  /** Vision adapters published beside the quants (`mmproj-*.gguf`). */
  readonly mmprojFiles: readonly { readonly file: string; readonly sizeBytes: number; readonly sha256: string | null }[]
  /**
   * Multi-part shards were found but are not offered: the managed transfer
   * publishes exactly one artifact per model today. Honest count over silence.
   */
  readonly shardedFileCount: number
  readonly readmeMarkdown: string | null
  readonly staffPick: boolean
  readonly blurb: string | null
}

/**
 * The curated staff picks (owner mandate 20260829: recent models that make
 * sense, not a graveyard). Every repo below was verified LIVE against the
 * Hugging Face API on 2026-08-29 — downloads, update recency and architecture
 * from the API's own `gguf` record, per the 20260814 law: verify in the
 * artifact/API, never from memory. Stats shown to the user are ALWAYS fetched
 * live; the pins only decide which models lead the empty-search view.
 */
export type CodevalancheDesktopLocalAiStaffPick = {
  readonly repoId: string
  readonly blurb: string
}

export const CODEVALANCHE_DESKTOP_LOCAL_AI_STAFF_PICKS: readonly CodevalancheDesktopLocalAiStaffPick[] = [
  // Owner, 19 Oct 2026: LFM2.5 leads Discover. Verified LIVE the same day:
  // official Liquid AI repo, gguf.architecture "lfm2moe", context 131072.
  {
    repoId: "LiquidAI/LFM2.5-24B-A2B-GGUF",
    blurb: "Liquid AI's 24B mixture-of-experts: about 2B active per token, reasoning and tool calling, 128K context.",
  },
  {
    repoId: "lmstudio-community/Qwen3.8-27B-GGUF",
    blurb: "State-of-the-art laptop-size model capable of reasoning, tool calling, and long context.",
  },
  {
    repoId: "ornith-ai/Ornith-1.5-9B-GGUF",
    blurb: "Small, fast general model — strong quality for its size.",
  },
  {
    repoId: "ornith-ai/Ornith-1.5-35B-A3B-GGUF",
    blurb: "Mixture-of-experts mid-size model: 35B knowledge at 3B-per-token speed.",
  },
  {
    repoId: "lmstudio-community/Muse-Glimmer-30B-GGUF",
    blurb: "Meta's open 30B model, tuned for creative and conversational work.",
  },
  {
    repoId: "lmstudio-community/Bonsai-27B-GGUF",
    blurb: "A 27B that runs in about 4GB — compact quantization-aware release.",
  },
  {
    repoId: "lmstudio-community/gemma-4-12B-it-QAT-GGUF",
    blurb: "Gemma 4 12B with quantization-aware training — vision capable.",
  },
  {
    repoId: "lmstudio-community/gemma-4-E4B-it-GGUF",
    blurb: "Gemma 4 E4B — entry-level vision model that fits almost anywhere.",
  },
  {
    repoId: "lmstudio-community/Qwen3.6-27B-GGUF",
    blurb: "Dense 27B Qwen 3.6 — a stable, widely-deployed all-rounder.",
  },
  {
    repoId: "nomic-ai/nomic-embed-text-v1.5-GGUF",
    blurb: "The standard local text-embedding model — small and battle-tested.",
  },
]

const HF_API_BASE = "https://huggingface.co"
const SEARCH_CACHE_TTL_MS = 60 * 1000
const STAFF_PICKS_CACHE_TTL_MS = 10 * 60 * 1000
/**
 * The publisher whose newest GGUF releases join the pins, so the empty-search
 * view never freezes on the day the pins were chosen. It is the community
 * publisher most pins already come from; the window keeps it to real news.
 */
const FRESH_RELEASES_AUTHOR = "lmstudio-community"
const FRESH_RELEASES_LIMIT = 6
const FRESH_RELEASES_MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000
const SEARCH_LIMIT_MAX = 50

type CodevalancheDesktopLocalAiBrowseFetch = (url: string, init?: {
  readonly method?: string
  readonly headers?: HeadersInit
  readonly signal?: AbortSignal
}) => Promise<Response>

const browseRemoteFetch: CodevalancheDesktopLocalAiBrowseFetch = createCodevalancheOutboundFetch("remote_api")

type BrowseCacheEntry<T> = { readonly at: number; readonly value: T }

const browseGlobal = globalThis as typeof globalThis & {
  __codevalancheDesktopLocalAiBrowseCache?: Map<string, BrowseCacheEntry<unknown>>
}

function getBrowseCache(): Map<string, BrowseCacheEntry<unknown>> {
  if (!browseGlobal.__codevalancheDesktopLocalAiBrowseCache) {
    browseGlobal.__codevalancheDesktopLocalAiBrowseCache = new Map()
  }
  return browseGlobal.__codevalancheDesktopLocalAiBrowseCache
}

/**
 * TTL cache with stale-on-error: a Hub hiccup serves the last good answer
 * instead of a blank Discover pane — the LM Studio behavior users expect from
 * a network-backed catalog page.
 */
async function cachedBrowseRead<T>(
  key: string,
  ttlMs: number,
  read: () => Promise<T>,
  options?: { readonly force?: boolean },
): Promise<T> {
  const cache = getBrowseCache()
  const hit = cache.get(key) as BrowseCacheEntry<T> | undefined
  const now = Date.now()
  if (hit && !options?.force && now - hit.at < ttlMs) return hit.value
  try {
    const value = await read()
    cache.set(key, { at: now, value })
    return value
  } catch (error) {
    if (hit) return hit.value
    throw error
  }
}

async function fetchHubJson(
  url: string,
  fetchImpl: CodevalancheDesktopLocalAiBrowseFetch,
): Promise<unknown> {
  const controller = new AbortController()
  const timeoutHandle = setTimeout(() => controller.abort(), 20_000)
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: controller.signal,
    })
    if (!response.ok) {
      throw new Error(`Hugging Face API answered HTTP ${response.status} for ${url}.`)
    }
    return await response.json()
  } finally {
    clearTimeout(timeoutHandle)
  }
}

// ------------------------------------------------------------- normalization

export function splitCodevalancheBrowseRepoId(repoId: string): { readonly publisher: string; readonly name: string } {
  const slash = repoId.indexOf("/")
  if (slash <= 0) return { publisher: "", name: repoId }
  return { publisher: repoId.slice(0, slash), name: repoId.slice(slash + 1) }
}

export function isCodevalancheBrowseRepoId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)
}

/**
 * Quant marker parsed from a GGUF file name — the vocabulary quantizers
 * actually publish (Q4_K_M, Q6_K, Q8_0, IQ4_XS, F16, BF16, "UD-Q4_K_M"…).
 * Null when the name carries none, which real repos use for single-precision
 * or exotic exports; those still list, labeled by their stem.
 */
export function parseCodevalancheBrowseQuantFromFileName(fileName: string): string | null {
  const stem = fileName.replace(/\.gguf$/i, "")
  const match = stem.match(/(?:^|[-_.])((?:UD-)?(?:I?Q\d+(?:_[A-Z0-9]+)*|F16|F32|BF16))(?:$|[-_.])/i)
  if (!match) return null
  return match[1].toUpperCase()
}

export function isCodevalancheBrowseShardedGgufFileName(fileName: string): boolean {
  return /-\d{5}-of-\d{5}\.gguf$/i.test(fileName)
}

function isMmprojFileName(fileName: string): boolean {
  // `mmproj-F16.gguf` and `gemma-4-26B-it-mmproj.gguf`, never `mmproject.gguf`.
  return /(?:^|[-_.])mmproj[-_.]/i.test(fileName) && /\.gguf$/i.test(fileName)
}

type HubSibling = {
  readonly rfilename: string
  readonly size?: number
  /**
   * The Hub's models API spells the LFS digest `lfs.sha256`; its tree API
   * spells the same value `oid` (sometimes `sha256:`-prefixed). Both are
   * accepted — the E2E run against the real API caught the first spelling
   * being the one that actually arrives (20260829).
   */
  readonly lfs?: { readonly sha256?: string; readonly oid?: string; readonly size?: number } | null
}

function readSiblingSha256(sibling: HubSibling): string | null {
  const raw = sibling.lfs?.sha256 ?? sibling.lfs?.oid
  if (typeof raw !== "string") return null
  const hex = raw.replace(/^sha256:/, "").trim().toLowerCase()
  return /^[a-f0-9]{64}$/.test(hex) ? hex : null
}

function readSiblingSize(sibling: HubSibling): number | null {
  const size = typeof sibling.lfs?.size === "number" ? sibling.lfs.size : sibling.size
  return typeof size === "number" && Number.isSafeInteger(size) && size > 0 ? size : null
}

export function normalizeCodevalancheBrowseSearchResults(
  payload: unknown,
  staffPickRepoIds: ReadonlySet<string>,
): CodevalancheDesktopLocalAiBrowseSearchRow[] {
  if (!Array.isArray(payload)) return []
  const rows: CodevalancheDesktopLocalAiBrowseSearchRow[] = []
  for (const entry of payload) {
    if (!entry || typeof entry !== "object") continue
    const record = entry as Record<string, unknown>
    const repoId = typeof record.id === "string" ? record.id : null
    if (!repoId || !isCodevalancheBrowseRepoId(repoId)) continue
    const { publisher, name } = splitCodevalancheBrowseRepoId(repoId)
    rows.push({
      repoId,
      publisher,
      name,
      downloads: typeof record.downloads === "number" ? record.downloads : 0,
      likes: typeof record.likes === "number" ? record.likes : 0,
      updatedAt: typeof record.lastModified === "string"
        ? record.lastModified
        : typeof record.createdAt === "string" ? record.createdAt : null,
      staffPick: staffPickRepoIds.has(repoId),
      blurb: null,
    })
  }
  return rows
}

/**
 * Capability chips from observable facts only: an mmproj sibling IS vision, a
 * chat template that names tools IS tool calling, a template or tag that names
 * a thinking channel IS reasoning, an embedding pipeline tag IS embedding.
 * Nothing is inferred from the model's marketing name.
 */
export function inferCodevalancheBrowseCapabilities(input: {
  readonly tags: readonly string[]
  readonly chatTemplate: string | null
  readonly hasMmproj: boolean
  readonly pipelineTag: string | null
}): CodevalancheDesktopLocalAiBrowseCapability[] {
  const capabilities: CodevalancheDesktopLocalAiBrowseCapability[] = []
  const template = input.chatTemplate ?? ""
  const tags = input.tags.map((tag) => tag.toLowerCase())
  if (input.hasMmproj || tags.includes("image-text-to-text")) capabilities.push("vision")
  if (/tool|function.?call/i.test(template) || tags.some((tag) => tag.includes("tool"))) {
    capabilities.push("tools")
  }
  if (/<think>|reasoning_content|\bthinking\b/i.test(template) || tags.includes("reasoning")) {
    capabilities.push("reasoning")
  }
  if (
    input.pipelineTag === "feature-extraction" ||
    input.pipelineTag === "sentence-similarity" ||
    tags.includes("sentence-similarity") ||
    tags.includes("feature-extraction")
  ) {
    capabilities.push("embedding")
  }
  return capabilities
}

/** The same observable facts, read from one repo's Hub record. */
function readCodevalancheBrowseRecordCapabilities(payload: unknown): CodevalancheDesktopLocalAiBrowseCapability[] {
  if (!payload || typeof payload !== "object") return []
  const record = payload as Record<string, unknown>
  const gguf = record.gguf && typeof record.gguf === "object" ? record.gguf as Record<string, unknown> : null
  const siblings = Array.isArray(record.siblings) ? record.siblings : []
  return inferCodevalancheBrowseCapabilities({
    tags: Array.isArray(record.tags) ? record.tags.filter((tag): tag is string => typeof tag === "string") : [],
    chatTemplate: gguf && typeof gguf.chat_template === "string" ? gguf.chat_template : null,
    hasMmproj: siblings.some((entry) =>
      Boolean(entry && typeof entry === "object" && typeof (entry as HubSibling).rfilename === "string" &&
        isMmprojFileName((entry as HubSibling).rfilename))),
    pipelineTag: typeof record.pipeline_tag === "string" ? record.pipeline_tag : null,
  })
}

/** "27B" from repo naming or absent — a label, never a computed claim. */
export function parseCodevalancheBrowseParametersLabel(repoName: string): string | null {
  const match = repoName.match(/(?:^|[-_.])(\d+(?:\.\d+)?[BM])(?:$|[-_.])/i)
  return match ? match[1].toUpperCase() : null
}

export function normalizeCodevalancheBrowseDetail(
  payload: unknown,
  options: {
    readonly fingerprint: CodevalancheDesktopHardwareFingerprint
    readonly staffPickRepoIds: ReadonlySet<string>
    readonly blurbsByRepoId: ReadonlyMap<string, string>
  },
): CodevalancheDesktopLocalAiBrowseDetail | null {
  if (!payload || typeof payload !== "object") return null
  const record = payload as Record<string, unknown>
  const repoId = typeof record.id === "string" ? record.id : null
  if (!repoId || !isCodevalancheBrowseRepoId(repoId)) return null
  const { publisher, name } = splitCodevalancheBrowseRepoId(repoId)

  const siblingsRaw = Array.isArray(record.siblings) ? record.siblings : []
  const siblings = siblingsRaw.filter(
    (entry): entry is HubSibling =>
      Boolean(entry && typeof entry === "object" && typeof (entry as HubSibling).rfilename === "string"),
  )

  const quants: CodevalancheDesktopLocalAiBrowseQuantOption[] = []
  const mmprojFiles: { file: string; sizeBytes: number; sha256: string | null }[] = []
  let shardedFileCount = 0
  for (const sibling of siblings) {
    const file = sibling.rfilename
    if (!/\.gguf$/i.test(file)) continue
    if (file.includes("/")) continue
    if (isMmprojFileName(file)) {
      const sizeBytes = readSiblingSize(sibling)
      if (sizeBytes !== null) {
        mmprojFiles.push({ file, sizeBytes, sha256: readSiblingSha256(sibling) })
      }
      continue
    }
    if (isCodevalancheBrowseShardedGgufFileName(file)) {
      shardedFileCount += 1
      continue
    }
    const sizeBytes = readSiblingSize(sibling)
    if (sizeBytes === null) continue
    quants.push({
      file,
      quant: parseCodevalancheBrowseQuantFromFileName(file) ?? file.replace(/\.gguf$/i, ""),
      sizeBytes,
      sha256: readSiblingSha256(sibling),
      fit: estimateCodevalancheDesktopLocalAiFit({ sizeBytes, fingerprint: options.fingerprint }),
      recommended: false,
    })
  }
  quants.sort((left, right) => left.sizeBytes - right.sizeBytes)
  const recommended = pickCodevalancheDesktopLocalAiRecommendedQuant(quants, options.fingerprint)
  const quantsWithBadge = quants.map((option) =>
    recommended && option.file === recommended.file ? { ...option, recommended: true } : option,
  )

  const gguf = record.gguf && typeof record.gguf === "object" ? record.gguf as Record<string, unknown> : null
  const cardData = record.cardData && typeof record.cardData === "object"
    ? record.cardData as Record<string, unknown>
    : null
  const tags = Array.isArray(record.tags)
    ? record.tags.filter((tag): tag is string => typeof tag === "string")
    : []
  const architecture = gguf && typeof gguf.architecture === "string" ? gguf.architecture : null
  const chatTemplate = gguf && typeof gguf.chat_template === "string" ? gguf.chat_template : null

  return {
    repoId,
    publisher,
    name,
    downloads: typeof record.downloads === "number" ? record.downloads : 0,
    likes: typeof record.likes === "number" ? record.likes : 0,
    updatedAt: typeof record.lastModified === "string" ? record.lastModified : null,
    revision: typeof record.sha === "string" && /^[a-f0-9]{40}$/.test(record.sha) ? record.sha : null,
    licenseId: cardData && typeof cardData.license === "string" ? cardData.license : null,
    licenseLink: cardData && typeof cardData.license_link === "string" ? cardData.license_link : null,
    architecture,
    // Unknown architecture keeps the resolver's optimism (the load is the
    // final check); a KNOWN architecture outside the build's table is an
    // honest "unlocks with an update", enforced before any byte moves.
    architectureRunnable: architecture === null
      ? true
      : CODEVALANCHE_ENGINE_SUPPORTED_ARCHITECTURES.has(architecture),
    contextLength: gguf && typeof gguf.context_length === "number" && Number.isSafeInteger(gguf.context_length)
      ? gguf.context_length
      : null,
    parametersLabel: parseCodevalancheBrowseParametersLabel(name),
    capabilities: inferCodevalancheBrowseCapabilities({
      tags,
      chatTemplate,
      hasMmproj: mmprojFiles.length > 0,
      pipelineTag: typeof record.pipeline_tag === "string" ? record.pipeline_tag : null,
    }),
    quants: quantsWithBadge,
    mmprojFiles,
    shardedFileCount,
    readmeMarkdown: null,
    staffPick: options.staffPickRepoIds.has(repoId),
    blurb: options.blurbsByRepoId.get(repoId) ?? null,
  }
}

// -------------------------------------------------------------------- reads

export type CodevalancheDesktopLocalAiBrowseDependencies = {
  readonly fetchImpl?: CodevalancheDesktopLocalAiBrowseFetch
  readonly staffPicks?: readonly CodevalancheDesktopLocalAiStaffPick[]
  readonly now?: () => number
}

function staffPickIds(deps?: CodevalancheDesktopLocalAiBrowseDependencies): ReadonlySet<string> {
  return new Set((deps?.staffPicks ?? CODEVALANCHE_DESKTOP_LOCAL_AI_STAFF_PICKS).map((pick) => pick.repoId))
}

export async function searchCodevalancheDesktopLocalAiBrowse(
  input: { readonly query: string; readonly sort?: CodevalancheDesktopLocalAiBrowseSort; readonly limit?: number },
  deps?: CodevalancheDesktopLocalAiBrowseDependencies,
): Promise<CodevalancheDesktopLocalAiBrowseSearchRow[]> {
  const fetchImpl = deps?.fetchImpl ?? browseRemoteFetch
  const query = input.query.trim()
  const limit = Math.max(1, Math.min(input.limit ?? 25, SEARCH_LIMIT_MAX))
  const sort = input.sort ?? "best"
  const params = new URLSearchParams({ filter: "gguf", limit: String(limit) })
  if (query) params.set("search", query)
  // Every choice sends an explicit order: without one the Hub picks its own,
  // and "Best" looked like it did nothing.
  params.set("sort", sort === "updated" ? "lastModified" : sort === "best" && query ? "trendingScore" : "downloads")
  params.set("direction", "-1")
  const key = `search:${params.toString()}`
  return cachedBrowseRead(key, SEARCH_CACHE_TTL_MS, async () => {
    const payload = await fetchHubJson(`${HF_API_BASE}/api/models?${params.toString()}`, fetchImpl)
    return normalizeCodevalancheBrowseSearchResults(payload, staffPickIds(deps))
  })
}

/**
 * The staff-picks listing for the empty search box: pinned order, live stats.
 * A pick whose repo stops answering drops from the list for that refresh
 * window instead of failing the whole view.
 */
export async function listCodevalancheDesktopLocalAiBrowseStaffPicks(
  deps?: CodevalancheDesktopLocalAiBrowseDependencies,
  options?: { readonly force?: boolean },
): Promise<CodevalancheDesktopLocalAiBrowseSearchRow[]> {
  const fetchImpl = deps?.fetchImpl ?? browseRemoteFetch
  const picks = deps?.staffPicks ?? CODEVALANCHE_DESKTOP_LOCAL_AI_STAFF_PICKS
  const now = deps?.now ?? Date.now
  return cachedBrowseRead("staff-picks", STAFF_PICKS_CACHE_TTL_MS, async () => {
    const rows = await Promise.all(picks.map(async (pick): Promise<CodevalancheDesktopLocalAiBrowseSearchRow | null> => {
      try {
        const payload = await fetchHubJson(`${HF_API_BASE}/api/models/${pick.repoId}`, fetchImpl)
        const record = payload as Record<string, unknown>
        const { publisher, name } = splitCodevalancheBrowseRepoId(pick.repoId)
        return {
          repoId: pick.repoId,
          publisher,
          name,
          downloads: typeof record.downloads === "number" ? record.downloads : 0,
          likes: typeof record.likes === "number" ? record.likes : 0,
          updatedAt: typeof record.lastModified === "string" ? record.lastModified : null,
          staffPick: true,
          capabilities: readCodevalancheBrowseRecordCapabilities(record),
          blurb: pick.blurb,
        }
      } catch {
        return null
      }
    }))
    const listed = rows.filter((row): row is CodevalancheDesktopLocalAiBrowseSearchRow => row !== null)
    if (listed.length === 0) {
      throw new Error("No staff pick answered; keeping the previous listing.")
    }
    const fresh = await readFreshReleases(fetchImpl, new Set(picks.map((pick) => pick.repoId)), now()).catch(() => [])
    return [...listed, ...fresh]
  }, options)
}

/**
 * The publisher's newest GGUF repos, newest first, inside the age window.
 * A sibling export of a repo already listed (same name plus a suffix) is
 * skipped so one release does not fill the list twice.
 */
export function selectCodevalancheBrowseFreshReleases(
  rows: readonly CodevalancheDesktopLocalAiBrowseSearchRow[],
  options: { readonly excludeRepoIds: ReadonlySet<string>; readonly nowMs: number; readonly limit?: number },
): CodevalancheDesktopLocalAiBrowseSearchRow[] {
  const stemOf = (repoId: string) => repoId.toLowerCase().replace(/-gguf$/, "")
  const stems = new Set([...options.excludeRepoIds, ...rows.map((row) => row.repoId)].map(stemOf))
  const picked: CodevalancheDesktopLocalAiBrowseSearchRow[] = []
  for (const row of rows) {
    if (picked.length >= (options.limit ?? FRESH_RELEASES_LIMIT)) break
    if (options.excludeRepoIds.has(row.repoId)) continue
    const updated = row.updatedAt ? Date.parse(row.updatedAt) : Number.NaN
    if (!Number.isFinite(updated) || options.nowMs - updated > FRESH_RELEASES_MAX_AGE_MS) continue
    const stem = stemOf(row.repoId)
    if ([...stems].some((other) => other !== stem && stem.startsWith(`${other}-`))) continue
    picked.push({ ...row, staffPick: false, fresh: true })
  }
  return picked
}

async function readFreshReleases(
  fetchImpl: CodevalancheDesktopLocalAiBrowseFetch,
  excludeRepoIds: ReadonlySet<string>,
  nowMs: number,
): Promise<CodevalancheDesktopLocalAiBrowseSearchRow[]> {
  const params = new URLSearchParams({
    author: FRESH_RELEASES_AUTHOR,
    filter: "gguf",
    sort: "createdAt",
    direction: "-1",
    limit: "20",
  })
  const payload = await fetchHubJson(`${HF_API_BASE}/api/models?${params.toString()}`, fetchImpl)
  const fresh = selectCodevalancheBrowseFreshReleases(
    normalizeCodevalancheBrowseSearchResults(payload, excludeRepoIds),
    { excludeRepoIds, nowMs },
  )
  // The listing carries no chat template or files; each new release's own
  // record does. A record that does not answer leaves the row without icons.
  return Promise.all(fresh.map(async (row) => {
    try {
      return { ...row, capabilities: readCodevalancheBrowseRecordCapabilities(await fetchHubJson(`${HF_API_BASE}/api/models/${row.repoId}`, fetchImpl)) }
    } catch {
      return row
    }
  }))
}
