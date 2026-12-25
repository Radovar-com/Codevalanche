"use client"
import { pickCodevalancheDiscoverVisionAdapter } from "@/lib/desktop/local-models/index.ts"
import { readCodevalancheStudioFormattingLocale } from "../../../../lib/localization/codevalancheStudioLocalization.ts"


import { SearchField } from "@/components/ui/search-field"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  Download,
  Check,
  CircleCheck as CheckCircle2,
  Cpu,
  ExternalLink,
  Eye,
  Hammer,
  Heart,
  LayoutPanelTop,
  RefreshCw,
  Rocket,
  Sparkles,
  ThumbsUp,
  X,
} from "@/components/ui/icons"

import { Spinner } from "@/app/_components/Spinner"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { createCodevalancheDesktopLocalAiErrorMessage } from "../../../../lib/ui/settings/codevalancheDesktopLocalAiErrorPresentation.ts"
import { Banner } from "@/components/ui/banner"
import { StatusPill } from "@/components/ui/status"
import { Button } from "@/components/ui/button"
import {
  CODEVALANCHE_LOCAL_ENGINE_INSTALL_CONFIRMATION_TOKEN,
  CODEVALANCHE_LOCAL_MODEL_DOWNLOAD_CONFIRMATION_TOKEN,
} from "@/lib/desktop/local-models/index.ts"
import {
  formatCodevalancheDiscoverBytes,
  formatCodevalancheDiscoverCount,
} from "./codevalancheDesktopLocalAiRowRuntimeControls"
import { CodevalancheDesktopLocalAiProducerMark } from "./CodevalancheDesktopLocalAiProducerMark"
import {
  getCodevalancheDesktopLocalAiEngineInstallError,
  humanizeCodevalancheDesktopLocalAiIssue,
  resolveCodevalancheDesktopLocalAiDiscoverFamilyKey,
  resolveCodevalancheDesktopLocalAiDiscoverLaunchNotice,
  resolveCodevalancheDesktopLocalAiDiscoverQuantOffer,
} from "./codevalancheDesktopLocalAiSectionHelpers"
import { renderCodevalancheDiscoverReadme } from "./codevalancheDesktopLocalAiDiscoverReadme"
import { formatCodevalancheLocalModelDisplayName } from "@/lib/desktop/local-models/index.ts"
import { createCodevalancheSettingsMessage, translateCodevalancheSettingsMessage, translateCodevalancheSettings as settingsT, type CodevalancheSettingsMessage } from "@/lib/localization/codevalancheSettingsLocalization"
import type { CodevalancheDesktopLocalAiLaunchQualification } from "@/lib/desktop/local-models/index.ts"
import { cancelCodevalancheDesktopLocalAiDownload, requestCodevalancheDesktopLocalAi, requestCodevalancheDesktopLocalAiBrowse } from "@/lib/desktop/local-models/codevalancheDesktopLocalAiRequest"
import { CodevalancheDesktopLocalAiCancelDownloadButton } from "./CodevalancheDesktopLocalAiCancelDownloadButton"
import { observeStateWithQuietFallback } from "@/lib/desktop/notifications/observeStateWithQuietFallback"

export { renderCodevalancheDiscoverReadme, stripCodevalancheDiscoverReadmeHtml } from "./codevalancheDesktopLocalAiDiscoverReadme"

/**
 * The Discover pane (LM Studio parity, 20260829): staff picks + live Hugging
 * Face search on the left, the selected model's stats / download options /
 * details / README on the right. Server work happens in
 * `/api/codevalanche-desktop/local-ai/browse`; installs go through the main
 * local-ai route's `install_browse_model` action with the same explicit
 * consent token every local download carries.
 *
 * Types are mirrored here rather than imported: this is a client component and
 * the browse module is server-only (node:crypto, node:fs, outbound door).
 */
export type CodevalancheDesktopLocalAiDiscoverFitVerdict =
  | "fullGPUOffload"
  | "partialGPUOffload"
  | "fitWithoutGPU"
  | "willNotFit"
  | "unknown"

type DiscoverSearchRow = {
  readonly repoId: string
  readonly publisher: string
  readonly name: string
  readonly downloads: number
  readonly likes: number
  readonly updatedAt: string | null
  readonly staffPick: boolean
  readonly fresh?: boolean
  readonly capabilities?: readonly ("vision" | "tools" | "reasoning" | "embedding")[]
  readonly blurb: string | null
}

type DiscoverQuantOption = {
  readonly file: string
  readonly quant: string
  readonly downloadBytes?: number
  readonly sizeBytes: number
  readonly sha256: string | null
  /** Every part of a split GGUF set, first part first (bug 11); absent for one file. */
  readonly parts?: readonly { readonly file: string; readonly sizeBytes: number; readonly sha256: string }[]
  readonly fit: CodevalancheDesktopLocalAiDiscoverFitVerdict
  readonly estimatedTokPerSec?: number | null
  readonly speedTier?: "blazing" | "fast" | "usable" | "slow" | "unknown"
  readonly recommended: boolean
}

type DiscoverQuantState = {
  readonly file: string
  readonly tag: string
  readonly modelId: string
  readonly installed: boolean
  readonly job: {
    readonly status: "queued" | "running" | "paused" | "succeeded" | "failed" | "canceled"
    readonly percent: number | null
    readonly resumable?: boolean
    readonly error: string | null
  } | null
  /** Lot C · C2: present only for a file the engine starts through a reviewed profile. */
  readonly launchQualification?: CodevalancheDesktopLocalAiLaunchQualification
}

type DiscoverDetail = {
  readonly repoId: string
  readonly publisher: string
  readonly name: string
  readonly downloads: number
  readonly likes: number
  readonly updatedAt: string | null
  readonly revision: string | null
  readonly licenseId: string | null
  readonly licenseLink: string | null
  readonly architecture: string | null
  readonly architectureRunnable: boolean
  readonly contextLength: number | null
  readonly parametersLabel: string | null
  readonly capabilities: readonly ("vision" | "tools" | "reasoning" | "embedding")[]
  readonly quants: readonly DiscoverQuantOption[]
  readonly mmprojFiles: readonly { readonly file: string; readonly sizeBytes: number; readonly sha256?: string | null }[]
  readonly shardedFileCount: number
  readonly readmeMarkdown: string | null
  readonly staffPick: boolean
  readonly blurb: string | null
}

type DiscoverSort = "best" | "downloads" | "updated"

/** The most one search asks for, and the most the engine gives (browse_reads.rs, `search`). */
const DISCOVER_SEARCH_LIMIT = 50
const DISCOVER_TRANSFER_FALLBACK_MS = 5_000
const DISCOVER_TRANSFER_SAFETY_READ_MS = 30_000

const DISCOVER_CHIP_CLASS =
  "inline-flex max-w-full items-center gap-1 rounded-[var(--cv-radius-pill)] border border-[var(--cv-border-subtle)] bg-[var(--cv-bg)] px-2 py-0 text-platform-caption font-medium text-[var(--cv-fg-secondary)] break-words"

/**
 * The list order for the chosen sort. "Best" keeps the source order (the pins'
 * curated order, or the Hub's own ranking for a search); the other two sort
 * whatever is shown, so the choice works on the staff picks too.
 */
export function sortCodevalancheDiscoverRows<Row extends { readonly downloads: number; readonly updatedAt: string | null }>(
  rows: readonly Row[],
  sort: DiscoverSort,
): readonly Row[] {
  if (sort === "best") return rows
  const updatedMs = (row: Row) => {
    const parsed = row.updatedAt ? Date.parse(row.updatedAt) : Number.NaN
    return Number.isFinite(parsed) ? parsed : 0
  }
  return [...rows].sort((left, right) =>
    sort === "downloads" ? right.downloads - left.downloads : updatedMs(right) - updatedMs(left),
  )
}

export function formatCodevalancheDiscoverUpdatedAgo(iso: string | null, now: Date = new Date()): string | null {
  if (!iso) return null
  const then = Date.parse(iso)
  if (!Number.isFinite(then)) return null
  const dayIndex = (date: Date) => {
    // Index the local calendar components at synthetic UTC midnight. Local
    // midnights themselves are not 24 hours apart over a clock change.
    const calendar = new Date(0)
    calendar.setUTCFullYear(date.getFullYear(), date.getMonth(), date.getDate())
    return calendar.getTime() / (24 * 60 * 60 * 1000)
  }
  const days = Math.max(0, dayIndex(now) - dayIndex(new Date(then)))
  if (days === 0) return settingsT("settings.localModels.discover.updatedToday")
  if (days === 1) return settingsT("settings.localModels.discover.updatedYesterday")
  // Past a month, "updated 74 days ago" reads worse than the date itself.
  if (days <= 30) return settingsT("settings.localModels.discover.updatedDaysAgo", { count: days })
  return formatCodevalancheDiscoverUpdatedDate(iso, now)
}

export function formatCodevalancheDiscoverUpdatedDate(iso: string | null, now: Date = new Date()): string | null {
  if (!iso) return null
  const then = new Date(iso)
  if (!Number.isFinite(then.getTime())) return null
  return then.toLocaleDateString(readCodevalancheStudioFormattingLocale(), {
    day: "numeric",
    month: "short",
    ...(then.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  })
}

/**
 * The four LM Studio fit badges, byte-for-byte wording, with the same tone
 * mapping (success / info / neutral / destructive). `unknown` renders nothing
 * — no fact, no badge.
 */
const LOCAL_MODEL_FIT_BADGES = {
  fullGPUOffload: { Glyph: Rocket, description: "settings.localModels.discover.fitFullGpuDescription", label: "settings.localModels.discover.fitFullGpu", ink: "text-[var(--cv-success)]" },
  partialGPUOffload: { Glyph: LayoutPanelTop, description: "settings.localModels.discover.fitPartialGpuDescription", label: "settings.localModels.discover.fitPartialGpu", ink: "text-[var(--cv-info)]" },
  fitWithoutGPU: { Glyph: Check, description: "settings.localModels.discover.fitCpuDescription", label: "settings.localModels.discover.fitCpu", ink: "text-[var(--cv-fg-muted)]" },
  willNotFit: { Glyph: X, description: "settings.localModels.discover.fitTooLargeDescription", label: "settings.localModels.discover.fitTooLarge", ink: "text-[var(--cv-danger)]" },
} as const

const DISCOVER_PILL_CLASS = "min-h-[var(--cv-control-sm)] px-[var(--cv-space-3)] py-0.5 [&>span:last-child]:whitespace-normal [&>span:last-child]:break-words"

export function CodevalancheDesktopLocalAiFitBadge({ verdict }: { readonly verdict: CodevalancheDesktopLocalAiDiscoverFitVerdict }) {
  if (verdict === "unknown") return null
  const { Glyph, description, label, ink } = LOCAL_MODEL_FIT_BADGES[verdict]
  return <StatusPill className={DISCOVER_PILL_CLASS} title={settingsT(description)}
    indicator={<Glyph className={"size-[var(--cv-icon)] " + ink} />}>
    {settingsT(label)}
  </StatusPill>
}

function CapabilityChips({ capabilities }: { readonly capabilities: DiscoverDetail["capabilities"] }) {
  if (capabilities.length === 0) return null
  return (
    <div className="flex flex-wrap items-center gap-2">
      {capabilities.includes("vision") && (
        <span className={DISCOVER_CHIP_CLASS}><Eye className="size-[var(--cv-icon)]" aria-hidden />{settingsT("settings.localModels.discover.capabilityVision")}</span>
      )}
      {capabilities.includes("tools") && (
        <span className={DISCOVER_CHIP_CLASS}><Hammer className="size-[var(--cv-icon)]" aria-hidden />{settingsT("settings.localModels.discover.capabilityTools")}</span>
      )}
      {capabilities.includes("reasoning") && (
        <span className={DISCOVER_CHIP_CLASS}><Sparkles className="size-[var(--cv-icon)]" aria-hidden />{settingsT("settings.localModels.discover.capabilityReasoning")}</span>
      )}
      {capabilities.includes("embedding") && (
        <span className={DISCOVER_CHIP_CLASS}><Cpu className="size-[var(--cv-icon)]" aria-hidden />{settingsT("settings.localModels.discover.capabilityEmbedding")}</span>
      )}
    </div>
  )
}

/** The row's capabilities as bare icons, named on hover (the chips carry the words in the detail). */
function CapabilityIcons({ capabilities }: { readonly capabilities: DiscoverDetail["capabilities"] | undefined }) {
  if (!capabilities || capabilities.length === 0) return null
  const icons = [
    ["vision", Eye, "settings.localModels.discover.capabilityVision"],
    ["tools", Hammer, "settings.localModels.discover.capabilityTools"],
    ["reasoning", Sparkles, "settings.localModels.discover.capabilityReasoning"],
    ["embedding", Cpu, "settings.localModels.discover.capabilityEmbedding"],
  ] as const
  return (
    <span className="ms-auto flex flex-none items-center gap-1 text-[var(--cv-fg-muted)]">
      {icons.filter(([capability]) => capabilities.includes(capability)).map(([capability, Icon, label]) => (
        <span key={capability} title={settingsT(label)} aria-label={settingsT(label)} role="img">
          <Icon className="size-[var(--cv-icon)]" aria-hidden />
        </span>
      ))}
    </span>
  )
}

/** A Discover error: a descriptor (re-translated on locale change) or an already localized sentence. */
type DiscoverError = CodevalancheSettingsMessage | string

/**
 * A cause the local-model error table names keeps its translated descriptor;
 * anything else gets the pane's own contextual sentence, never the raw text.
 */
function presentDiscoverFailure(
  cause: unknown,
  raw: string,
  fallbackKey: "settings.localModels.discover.listUnavailable" | "settings.localModels.discover.detailUnavailable" | "settings.localModels.discover.installFailed" | "settings.localModels.discover.cancelFailed",
): DiscoverError {
  const named = createCodevalancheDesktopLocalAiErrorMessage(cause)
  // The list and the details come from Hugging Face, never from the engine: with no internet the person was told
  // "The local model engine is unavailable. Check its status."
  const fromTheHub = fallbackKey === "settings.localModels.discover.listUnavailable" || fallbackKey === "settings.localModels.discover.detailUnavailable"
  if (fromTheHub && (named.key as string) === "errors.localModels.unavailable") return createCodevalancheSettingsMessage(fallbackKey)
  if ((named.key as string) !== "errors.localModels.failed") return named
  const fallback = settingsT(fallbackKey)
  return humanizeCodevalancheDesktopLocalAiIssue(raw, fallback) ?? fallback
}

function showDiscoverError(error: DiscoverError): string {
  return typeof error === "string" ? error : translateCodevalancheSettingsMessage(error)
}

export function CodevalancheDesktopLocalAiDiscoverPane({
  engineAvailable,
  onModelsChanged,
  inDialog = false,
}: {
  readonly engineAvailable: boolean
  readonly onModelsChanged: () => void
  readonly inDialog?: boolean
}) {
  const [searchTerm, setSearchTerm] = useState("")
  const [sort, setSort] = useState<DiscoverSort>("best")
  const [rows, setRows] = useState<readonly DiscoverSearchRow[]>([])
  const [rowsMode, setRowsMode] = useState<"staff-picks" | "search">("staff-picks")
  const [rowsLoading, setRowsLoading] = useState(false)
  const [rowsError, setRowsError] = useState<DiscoverError | null>(null)
  const [selectedRepoId, setSelectedRepoId] = useState<string | null>(null)
  const [detail, setDetail] = useState<DiscoverDetail | null>(null)
  const [quantStates, setQuantStates] = useState<readonly DiscoverQuantState[]>([])
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<DiscoverError | null>(null)
  const [installErrorEntry, setInstallErrorEntry] = useState<{ readonly repoId: string; readonly error: DiscoverError } | null>(null)
  // A refusal belongs to the model it was asked for, also when another one was opened before the answer.
  const installError = installErrorEntry && installErrorEntry.repoId === detail?.repoId ? installErrorEntry.error : null
  const [installingFiles, setInstallingFiles] = useState<readonly string[]>([])
  const [cancelingFiles, setCancelingFiles] = useState<readonly string[]>([])
  const searchRequestRef = useRef<AbortController | null>(null)
  const selectedRepoRef = useRef<string | null>(null)
  const detailRequestRef = useRef<AbortController | null>(null)
  const detailObservationRef = useRef<(ReturnType<typeof observeStateWithQuietFallback> & { repoId: string }) | null>(null)
  const revalidateRepoRef = useRef<string | null>(null)
  const activeInstallRef = useRef(false)

  const applyQuantStates = useCallback((states: readonly DiscoverQuantState[]) => {
    activeInstallRef.current = states.some(({ job }) => job?.status === "queued" || job?.status === "running")
    setQuantStates(states)
  }, [])

  const loadStaffPicks = useCallback(async (fresh = false) => {
    searchRequestRef.current?.abort()
    const listRequest = new AbortController()
    searchRequestRef.current = listRequest
    setRowsLoading(true)
    setRowsError(null)
    try {
      const params = new URLSearchParams({ op: "staff-picks" })
      if (fresh) params.set("fresh", "1")
      const response = await requestCodevalancheDesktopLocalAiBrowse(params, { cache: "no-store", signal: listRequest.signal })
      const payload = await response.json().catch(() => ({})) as { ok?: boolean; rows?: DiscoverSearchRow[]; error?: string }
      if (listRequest.signal.aborted) return
      if (!response.ok || !payload.ok || !Array.isArray(payload.rows)) {
        setRowsError(presentDiscoverFailure(payload, payload.error || "discover_list_failed", "settings.localModels.discover.listUnavailable"))
        return
      }
      setRows(payload.rows)
      setRowsMode("staff-picks")
    } catch (error) {
      if (listRequest.signal.aborted) return
      setRowsError(presentDiscoverFailure(error, error instanceof Error ? error.message : "discover_list_failed", "settings.localModels.discover.listUnavailable"))
    } finally {
      if (!listRequest.signal.aborted) {
        searchRequestRef.current = null
        setRowsLoading(false)
      }
    }
  }, [])

  const runSearch = useCallback(async (query: string, activeSort: DiscoverSort) => {
    if (!query.trim()) {
      void loadStaffPicks()
      return
    }
    searchRequestRef.current?.abort()
    const listRequest = new AbortController()
    searchRequestRef.current = listRequest
    setRowsLoading(true)
    setRowsError(null)
    try {
      const params = new URLSearchParams({ op: "search", q: query.trim(), sort: activeSort, limit: String(DISCOVER_SEARCH_LIMIT) })
      const response = await requestCodevalancheDesktopLocalAiBrowse(params, { cache: "no-store", signal: listRequest.signal })
      const payload = await response.json().catch(() => ({})) as { ok?: boolean; rows?: DiscoverSearchRow[]; error?: string }
      if (listRequest.signal.aborted) return
      if (!response.ok || !payload.ok || !Array.isArray(payload.rows)) {
        setRowsError(presentDiscoverFailure(payload, payload.error || "discover_list_failed", "settings.localModels.discover.listUnavailable"))
        return
      }
      setRows(payload.rows)
      setRowsMode("search")
    } catch (error) {
      if (listRequest.signal.aborted) return
      setRowsError(presentDiscoverFailure(error, error instanceof Error ? error.message : "discover_list_failed", "settings.localModels.discover.listUnavailable"))
    } finally {
      if (!listRequest.signal.aborted) {
        searchRequestRef.current = null
        setRowsLoading(false)
      }
    }
  }, [loadStaffPicks])

  // Load recommendations immediately. Only typed searches need a debounce.
  useEffect(() => {
    const handle = searchTerm.trim()
      ? window.setTimeout(() => void runSearch(searchTerm, sort), 350)
      : undefined
    if (handle === undefined) void loadStaffPicks()
    return () => {
      if (handle !== undefined) window.clearTimeout(handle)
      searchRequestRef.current?.abort()
    }
  }, [searchTerm, sort, runSearch, loadStaffPicks])

  const loadDetail = useCallback(async (repoId: string) => {
    selectedRepoRef.current = repoId
    detailObservationRef.current?.release()
    detailObservationRef.current = null
    detailRequestRef.current?.abort()
    const request = new AbortController()
    detailRequestRef.current = request
    setSelectedRepoId(repoId)
    setDetailLoading(true)
    setDetailError(null)
    try {
      const params = new URLSearchParams({ op: "detail", repo: repoId })
      const response = await requestCodevalancheDesktopLocalAiBrowse(params, { cache: "no-store", signal: request.signal })
      const payload = await response.json().catch(() => ({})) as {
        ok?: boolean
        detail?: DiscoverDetail
        quantStates?: DiscoverQuantState[]
        error?: string
      }
      if (request.signal.aborted) return
      if (!response.ok || !payload.ok || !payload.detail) {
        setDetail(null)
        setDetailError(presentDiscoverFailure(payload, payload.error || "discover_detail_failed", "settings.localModels.discover.detailUnavailable"))
        return
      }
      setDetail(payload.detail)
      applyQuantStates(payload.quantStates ?? [])
    } catch (error) {
      if (request.signal.aborted) return
      setDetail(null)
      setDetailError(presentDiscoverFailure(error, error instanceof Error ? error.message : "discover_detail_failed", "settings.localModels.discover.detailUnavailable"))
    } finally {
      if (!request.signal.aborted) {
        detailRequestRef.current = null
        setDetailLoading(false)
      }
    }
  }, [applyQuantStates])

  useEffect(() => () => detailRequestRef.current?.abort(), [])

  useEffect(() => {
    if (!selectedRepoId || detailLoading || detail?.repoId !== selectedRepoId) return
    const observation = observeStateWithQuietFallback("local-ai", async (signal) => {
      const params = new URLSearchParams({ op: "detail", repo: selectedRepoId, readme: "0" })
      const response = await requestCodevalancheDesktopLocalAiBrowse(params, { cache: "no-store", signal })
      const payload = await response.json() as { ok?: boolean; quantStates?: DiscoverQuantState[] } | null
      signal.throwIfAborted()
      if (!response.ok || !payload?.ok || !Array.isArray(payload.quantStates)) {
        throw new Error("discover_detail_failed")
      }
      applyQuantStates(payload.quantStates)
    }, DISCOVER_TRANSFER_FALLBACK_MS, () => activeInstallRef.current, {
      delayWhenSourceObservedMs: DISCOVER_TRANSFER_SAFETY_READ_MS,
    })
    const scopedObservation = { ...observation, repoId: selectedRepoId }
    detailObservationRef.current = scopedObservation
    if (revalidateRepoRef.current === selectedRepoId) {
      revalidateRepoRef.current = null
      observation.refresh()
    }
    return () => {
      observation.release()
      if (detailObservationRef.current === scopedObservation) detailObservationRef.current = null
    }
  }, [applyQuantStates, detail, detailLoading, selectedRepoId])

  const installQuant = useCallback(async (option: DiscoverQuantOption, interrupted?: DiscoverQuantState) => {
    if (!detail) return
    const setInstallError = (error: DiscoverError | null) => setInstallErrorEntry(error ? { repoId: detail.repoId, error } : null)
    setInstallError(null)
    if (!option.sha256) {
      setInstallError(createCodevalancheSettingsMessage("settings.localModels.discover.noDigestRefusal"))
      return
    }
    if (!detail.revision) {
      setInstallError(createCodevalancheSettingsMessage("settings.localModels.discover.noRevisionRefusal"))
      return
    }
    setInstallingFiles((current) => [...current, option.file])
    try {
      if (!engineAvailable) {
        const engineResponse = await requestCodevalancheDesktopLocalAi("", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            action: "install_engine",
            confirmationToken: CODEVALANCHE_LOCAL_ENGINE_INSTALL_CONFIRMATION_TOKEN,
          }),
        })
        const enginePayload = await engineResponse.json().catch(() => ({})) as {
          ok?: boolean
          error?: string | null
          action?: { ok?: boolean; message?: string | null } | null
        }
        const engineError = getCodevalancheDesktopLocalAiEngineInstallError({
          responseOk: engineResponse.ok,
          payload: enginePayload,
        })
        if (engineError) {
          setInstallError(createCodevalancheDesktopLocalAiErrorMessage(enginePayload))
          return
        }
      }
      const visionAdapter = pickCodevalancheDiscoverVisionAdapter(detail.mmprojFiles)
      const response = await requestCodevalancheDesktopLocalAi("", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(interrupted ? {
          action: interrupted.job?.status === "paused" ? "resume" : "retry",
          modelId: interrupted.modelId,
          confirmationToken: CODEVALANCHE_LOCAL_MODEL_DOWNLOAD_CONFIRMATION_TOKEN,
        } : {
          action: "install_browse_model",
          confirmationToken: CODEVALANCHE_LOCAL_MODEL_DOWNLOAD_CONFIRMATION_TOKEN,
          artifact: {
            repoId: detail.repoId,
            file: option.file,
            quant: option.quant,
            sha256: option.sha256,
            sizeBytes: option.sizeBytes,
            ...(option.parts ? { parts: option.parts } : {}),
            ...(visionAdapter ? { mmproj: visionAdapter } : {}),
            revision: detail.revision,
            displayName: `${formatCodevalancheLocalModelDisplayName(detail.name)} ${option.quant}`,
            architecture: detail.architecture,
            contextLength: detail.contextLength,
            licenseId: detail.licenseId,
            capabilities: detail.capabilities,
            emitsReasoningChannel: detail.capabilities.includes("reasoning"),
          },
        }),
      })
      const payload = await response.json().catch(() => ({})) as {
        ok?: boolean
        error?: string | null
        action?: { message?: string }
      }
      if (!response.ok || payload.ok === false) {
        setInstallError(presentDiscoverFailure(payload, payload.action?.message || payload.error || "discover_install_failed", "settings.localModels.discover.installFailed"))
        return
      }
      onModelsChanged()
      const observation = detailObservationRef.current
      if (observation?.repoId === detail.repoId) observation.refresh()
      else if (selectedRepoRef.current === detail.repoId) revalidateRepoRef.current = detail.repoId
    } catch (error) {
      setInstallError(presentDiscoverFailure(error, error instanceof Error ? error.message : "discover_install_failed", "settings.localModels.discover.installFailed"))
    } finally {
      setInstallingFiles((current) => current.filter((file) => file !== option.file))
    }
  }, [detail, engineAvailable, onModelsChanged])

  // COR-L (owner, 5 Dec 2026): a started download can be canceled from its
  // row. No question first; the engine stops the transfer and removes the
  // partial file, and the row offers Download again.
  const cancelQuant = useCallback(async (repoId: string, state: DiscoverQuantState) => {
    const setInstallError = (error: DiscoverError | null) => setInstallErrorEntry(error ? { repoId, error } : null)
    setInstallError(null)
    setCancelingFiles((current) => current.includes(state.file) ? current : [...current, state.file])
    try {
      const response = await cancelCodevalancheDesktopLocalAiDownload(state.modelId)
      const payload = await response.json().catch(() => ({})) as {
        ok?: boolean
        error?: string | null
        action?: { message?: string }
      }
      if (!response.ok || payload.ok === false) {
        setInstallError(presentDiscoverFailure(payload, payload.action?.message || payload.error || "discover_cancel_failed", "settings.localModels.discover.cancelFailed"))
        return
      }
      onModelsChanged()
      detailObservationRef.current?.refresh()
    } catch (error) {
      setInstallError(presentDiscoverFailure(error, error instanceof Error ? error.message : "discover_cancel_failed", "settings.localModels.discover.cancelFailed"))
    } finally {
      setCancelingFiles((current) => current.filter((file) => file !== state.file))
    }
  }, [onModelsChanged])

  const sortedRows = useMemo(() => sortCodevalancheDiscoverRows(rows, sort), [rows, sort])
  const quantStateByFile = useMemo(() => new Map(quantStates.map((state) => [state.file, state])), [quantStates])
  const launchNotice = resolveCodevalancheDesktopLocalAiDiscoverLaunchNotice(quantStates)

  return (
    <div
      className={inDialog ? "flex min-h-0 w-full flex-1 flex-col overflow-hidden" : "flex w-full flex-col gap-3"}
      data-testid="local-ai-discover-pane"
      data-in-dialog={inDialog || undefined}
    >
      <div className={inDialog
        ? "flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--cv-border-subtle)]/60 bg-[color-mix(in_srgb,var(--cv-surface-raised)_45%,var(--cv-surface))] px-4 py-3 sm:px-5"
        : "flex flex-wrap items-center gap-2"
      }>
        <SearchField value={searchTerm} onValueChange={setSearchTerm} size="sm"
          placeholder={settingsT("settings.localModels.discover.searchPlaceholder")}
          aria-label={settingsT("settings.localModels.discover.searchPlaceholder")}
          className="min-w-[calc(var(--cv-u)*220)] flex-1" data-testid="local-ai-discover-search" />
        <Select
          value={sort}
          onValueChange={(value) => {
            if (value === "best" || value === "downloads" || value === "updated") setSort(value)
          }}
        >
          <SelectTrigger presentation="caption" size="default"
            aria-label={settingsT("settings.localModels.discover.sortLabel")}
            className="w-[calc(var(--cv-u)*148)] shrink-0"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="best">{settingsT("settings.localModels.discover.sortBest")}</SelectItem>
            <SelectItem value="downloads">{settingsT("settings.localModels.discover.sortDownloads")}</SelectItem>
            <SelectItem value="updated">{settingsT("settings.localModels.discover.sortUpdated")}</SelectItem>
          </SelectContent>
        </Select>
      </div>

      <div className={inDialog
        ? "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden md:flex-row"
        : "flex min-h-0 min-w-0 flex-col gap-3 lg:flex-row"
      }>
        <div className={inDialog
          ? "flex min-h-0 min-w-0 w-full flex-col border-b border-[var(--cv-border-subtle)]/75 bg-[color-mix(in_srgb,var(--cv-surface-raised)_25%,var(--cv-surface))] md:w-[42%] md:border-b-0 md:border-e"
          : "flex min-h-0 min-w-0 w-full flex-col gap-1 lg:w-[46%]"
        }>
          <div className={inDialog
            ? "flex shrink-0 items-center justify-between px-4 py-2 text-platform-caption font-medium text-[var(--cv-fg-muted)]"
            : "flex items-center justify-between text-platform-caption text-[var(--cv-fg-muted)]"
          }>
            <span>
              {rowsMode === "staff-picks"
                ? settingsT("settings.localModels.discover.staffPicksHeading")
                : settingsT(rows.length >= DISCOVER_SEARCH_LIMIT ? "settings.localModels.discover.firstResultsHeading"
                  : "settings.localModels.discover.resultsHeading", { count: rows.length })}
            </span>
            {rowsLoading ? (
              <Spinner className="size-[var(--cv-icon)]" />
            ) : rowsMode === "staff-picks" ? (
              <Button
                type="button"
                variant="ghost"
                size="unstyled"
                onClick={() => void loadStaffPicks(true)}
                aria-label={settingsT("common.refresh")}
                title={settingsT("common.refresh")}
                className="grid size-6 place-items-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-muted)] ui-hover-surface"
                data-testid="local-ai-discover-refresh"
              >
                <RefreshCw className="size-[var(--cv-icon)]" aria-hidden />
              </Button>
            ) : null}
          </div>
          {rowsError && (
            <div className={inDialog ? "px-3 pb-2" : undefined}>
              <Banner tone="warning" className="break-words">
                {showDiscoverError(rowsError)}
              </Banner>
            </div>
          )}
          <div
            className={inDialog
              ? "flex min-h-0 min-w-0 flex-1 flex-col gap-1.5 overflow-y-auto overscroll-contain px-3 pb-3 [scrollbar-gutter:stable]"
              : "flex min-w-0 max-h-[clamp(420px,calc(100vh-320px),600px)] flex-col gap-1 overflow-y-auto pr-1"
            }
            role="listbox"
            aria-label={settingsT("settings.localModels.discover.staffPicksHeading")}
          >
            {sortedRows.map((row) => (
              <Button variant="native" size="unstyled"
                key={row.repoId}
                type="button"
                role="option"
                aria-selected={selectedRepoId === row.repoId}
                onClick={() => void loadDetail(row.repoId)}
                className={
                  "flex min-w-0 w-full items-start gap-2.5 rounded-[var(--cv-radius-control)] border p-2.5 text-left transition-colors " +
                  (selectedRepoId === row.repoId
                    ? "border-[var(--cv-focus-ring)] bg-[var(--cv-accent-subtle)]"
                    : "border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] ui-hover-card")
                }
                data-testid={`local-ai-discover-row-${row.repoId}`}
              >
                <CodevalancheDesktopLocalAiProducerMark
                  producer={resolveCodevalancheDesktopLocalAiDiscoverFamilyKey({ repoId: row.repoId, name: row.name })}
                  className="mt-0.5 size-[var(--cv-icon-lg)] shrink-0"
                />
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="flex items-center gap-2">
                  <span className="truncate text-platform-caption font-semibold text-[var(--cv-fg)]">{formatCodevalancheLocalModelDisplayName(row.name)}</span>
                  {row.staffPick && (
                    <span className="inline-flex flex-none items-center gap-1 rounded-[var(--cv-radius-pill)] border border-[var(--cv-accent)]/50 bg-[var(--cv-accent-subtle)] px-1.5 text-platform-caption font-semibold text-[var(--cv-accent)]">
                      <CheckCircle2 className="size-[var(--cv-icon)]" aria-hidden />
                      {settingsT("settings.localModels.discover.staffPickBadge")}
                    </span>
                  )}
                  {row.fresh && (
                    <span className="inline-flex flex-none items-center gap-1 rounded-[var(--cv-radius-pill)] bg-[color-mix(in_srgb,var(--cv-fg)_5.5%,transparent)] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--cv-fg)_10%,transparent)] px-1.5 text-platform-caption font-medium text-[var(--cv-fg-secondary)]">
                      <span aria-hidden="true" className="size-1.5 rounded-[var(--cv-radius-pill)] bg-[var(--cv-info)]" />
                      {settingsT("settings.localModels.discover.newBadge")}
                    </span>
                  )}
                  <CapabilityIcons capabilities={row.capabilities} />
                </span>
                <span className="truncate text-platform-caption text-[var(--cv-fg-muted)]">
                  {row.blurb ?? row.repoId}
                </span>
                <span className="flex items-center gap-2 text-platform-caption text-[var(--cv-fg-muted)]">
                  <span className="inline-flex items-center gap-1"><Download className="size-[var(--cv-icon)]" aria-hidden />{formatCodevalancheDiscoverCount(row.downloads)}</span>
                  <span className="inline-flex items-center gap-1"><Heart className="size-[var(--cv-icon)]" aria-hidden />{formatCodevalancheDiscoverCount(row.likes)}</span>
                  {formatCodevalancheDiscoverUpdatedAgo(row.updatedAt) && (
                    <span title={formatCodevalancheDiscoverUpdatedDate(row.updatedAt) ?? undefined}>{formatCodevalancheDiscoverUpdatedAgo(row.updatedAt)}</span>
                  )}
                </span>
                </span>
              </Button>
            ))}
            {!rowsLoading && !rowsError && rows.length === 0 && (
              <p className="p-2 text-platform-caption text-[var(--cv-fg-muted)]">
                {settingsT("settings.localModels.discover.noResults")}
              </p>
            )}
          </div>
        </div>

        {/* min-w-0 is load-bearing: without it this flex child's min-width is
            its widest line (README code, long banner text) and the whole pane
            grows past the dialog instead of wrapping/scrolling inside it. */}
        <div className={inDialog
          ? "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--cv-surface)]"
          : "min-h-0 min-w-0 flex-1 overflow-hidden rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] p-3"
        }>
          {!selectedRepoId && (
            <div className={inDialog ? "flex flex-1 items-center justify-center p-6 text-center" : undefined}>
              <p className="text-platform-caption text-[var(--cv-fg-muted)]">
                {settingsT("settings.localModels.discover.selectPrompt")}
              </p>
            </div>
          )}
          {selectedRepoId && detailLoading && (
            <div className={inDialog ? "flex flex-1 items-center justify-center gap-2 p-6 text-platform-caption text-[var(--cv-fg-muted)]" : "flex items-center gap-2 text-platform-caption text-[var(--cv-fg-muted)]"}>
              <Spinner className="size-[var(--cv-icon)]" />
              {settingsT("settings.localModels.discover.loadingDetail")}
            </div>
          )}
          {selectedRepoId && !detailLoading && detailError && (
            <div className={inDialog ? "p-4 sm:p-5" : undefined}>
              <Banner tone="warning" className="break-words">{showDiscoverError(detailError)}</Banner>
            </div>
          )}
          {detail && !detailLoading && (
            <div
              className={inDialog
                ? "flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5 [scrollbar-gutter:stable]"
                : "flex min-w-0 max-h-[clamp(460px,calc(100vh-280px),640px)] flex-col gap-3 overflow-y-auto pr-1"
              }
              data-testid="local-ai-discover-detail"
            >
              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-2">
                    <CodevalancheDesktopLocalAiProducerMark
                      producer={resolveCodevalancheDesktopLocalAiDiscoverFamilyKey({
                        repoId: detail.repoId,
                        name: detail.name,
                        architecture: detail.architecture,
                      })}
                      className="size-[var(--cv-icon-lg)] shrink-0"
                    />
                    <h4 className="truncate text-platform-body font-semibold text-[var(--cv-fg)]">{formatCodevalancheLocalModelDisplayName(detail.name)}</h4>
                  </span>
                  <a
                    href={`https://huggingface.co/${detail.repoId}`}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="inline-flex flex-none items-center gap-1 rounded-[var(--cv-radius-control)] border border-[var(--cv-border)] px-2 py-0 text-platform-caption font-medium text-[var(--cv-fg-secondary)] ui-hover-card"
                  >
                    {settingsT("settings.localModels.discover.openOnWeb")}
                    <ExternalLink className="size-[var(--cv-icon)]" aria-hidden />
                  </a>
                </div>
                <p className="text-platform-caption text-[var(--cv-fg-muted)]">{detail.repoId}</p>
                <div className="flex flex-wrap items-center gap-2 text-platform-caption text-[var(--cv-fg-muted)]">
                  <span className={DISCOVER_CHIP_CLASS}><Download className="size-[var(--cv-icon)]" aria-hidden />{formatCodevalancheDiscoverCount(detail.downloads)}</span>
                  <span className={DISCOVER_CHIP_CLASS}><Heart className="size-[var(--cv-icon)]" aria-hidden />{formatCodevalancheDiscoverCount(detail.likes)}</span>
                  {formatCodevalancheDiscoverUpdatedAgo(detail.updatedAt) && (
                    <span className={DISCOVER_CHIP_CLASS} title={formatCodevalancheDiscoverUpdatedDate(detail.updatedAt) ?? undefined}>{formatCodevalancheDiscoverUpdatedAgo(detail.updatedAt)}</span>
                  )}
                  {detail.staffPick && (
                    <span className="inline-flex items-center gap-1 rounded-[var(--cv-radius-pill)] border border-[var(--cv-accent)]/50 bg-[var(--cv-accent-subtle)] px-2 py-0 text-platform-caption font-semibold text-[var(--cv-accent)]">
                      <CheckCircle2 className="size-[var(--cv-icon)]" aria-hidden />
                      {settingsT("settings.localModels.discover.staffPickBadge")}
                    </span>
                  )}
                </div>
                {detail.blurb && <p className="text-platform-caption text-[var(--cv-fg-muted)]">{detail.blurb}</p>}
                <CapabilityChips capabilities={detail.capabilities} />
              </div>

              {!detail.architectureRunnable && (
                <Banner tone="warning" className="break-words">
                  {settingsT("settings.localModels.discover.architectureLocked", { architecture: detail.architecture ?? "?" })}
                </Banner>
              )}

              {launchNotice && (
                <Banner tone="warning" className="break-words" data-testid="local-ai-discover-launch-notice">
                  {settingsT(launchNotice)}
                </Banner>
              )}

              <div className="flex flex-col gap-2">
                <h5 className="text-platform-caption font-semibold text-[var(--cv-fg)]">
                  {settingsT("settings.localModels.discover.downloadOptionsHeading")}
                </h5>
                {installError && (
                  <Banner tone="danger" className="break-words" data-testid="local-ai-discover-install-error">
                    {showDiscoverError(installError)}
                  </Banner>
                )}
                {detail.quants.length === 0 && (
                  <p className="text-platform-caption text-[var(--cv-fg-muted)]">
                    {settingsT("settings.localModels.discover.noSingleFileQuants")}
                  </p>
                )}
                {detail.quants.map((option) => {
                  const state = quantStateByFile.get(option.file)
                  const activeJob = state?.job && (state.job.status === "queued" || state.job.status === "running")
                    ? state.job
                    : null
                  const isStartingInstall = installingFiles.includes(option.file)
                  const interrupted = state?.job?.status === "paused"
                    || (state?.job?.status === "failed" && state.job.resumable === true) ? state : undefined
                  return (
                    <div
                      key={option.file}
                      className="flex min-w-0 flex-wrap items-center gap-2 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[color-mix(in_srgb,var(--cv-surface-raised)_55%,var(--cv-surface))] px-3 py-2.5"
                      data-testid={`local-ai-discover-quant-${option.quant}`}
                    >
                      <span className="min-w-[74px] max-w-full break-words font-mono text-platform-caption font-semibold text-[var(--cv-fg)]">{option.quant}</span>
                      <span className="min-w-[64px] max-w-full text-platform-caption text-[var(--cv-fg-muted)]">{formatCodevalancheDiscoverBytes(option.downloadBytes ?? option.sizeBytes)}</span>
                      {detail.architectureRunnable && <CodevalancheDesktopLocalAiFitBadge verdict={option.fit} />}
                      {detail.architectureRunnable && typeof option.estimatedTokPerSec === "number" && option.estimatedTokPerSec > 0 && (
                        <span
                          className={
                            "inline-flex flex-none items-center gap-1 rounded-[var(--cv-radius-pill)] border px-2 py-0 text-platform-caption font-mono font-medium " +
                            (option.speedTier === "blazing"
                              ? "border-[var(--cv-success)]/40 bg-[var(--cv-success)]/10 text-[var(--cv-success)]"
                              : option.speedTier === "fast"
                                ? "border-[var(--cv-info)]/40 bg-[var(--cv-info)]/10 text-[var(--cv-info)]"
                                : option.speedTier === "slow"
                                  ? "border-[var(--cv-danger)]/40 bg-[var(--cv-danger)]/10 text-[var(--cv-danger)]"
                                  : "border-[var(--cv-border-subtle)] bg-[var(--cv-bg)] text-[var(--cv-fg-secondary)]")
                          }
                          data-testid={`local-ai-discover-speed-${option.quant}`}
                        >
                          {settingsT("settings.localModels.runtime.generationSpeed", { value: `~${option.estimatedTokPerSec}` })}
                        </span>
                      )}
                      {detail.architectureRunnable && option.recommended && (
                        <span
                          className="inline-flex flex-none items-center gap-1 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-strong)] px-1 py-0 text-platform-caption text-[var(--cv-fg-secondary)]"
                          title={settingsT("settings.localModels.discover.recommendedDescription")}
                        >
                          <ThumbsUp className="size-[var(--cv-icon)]" aria-hidden />
                        </span>
                      )}
                      <span className="flex-1" />
                      {state?.installed ? (
                        <StatusPill className={DISCOVER_PILL_CLASS} indicator={<Check className="size-[var(--cv-icon)] text-[var(--cv-success)]" />}>
                          {settingsT("settings.localModels.discover.installed")}
                        </StatusPill>
                      ) : activeJob && state ? (
                        <span className="inline-flex items-center gap-1">
                          <StatusPill className={DISCOVER_PILL_CLASS} indicator={<Spinner className="size-[var(--cv-icon)] text-[var(--cv-info)]" />}>
                            {settingsT("settings.localModels.discover.downloadingPercent", {
                              percent: String(activeJob.percent ?? 0),
                            })}
                          </StatusPill>
                          <CodevalancheDesktopLocalAiCancelDownloadButton
                            pending={cancelingFiles.includes(option.file)}
                            onCancel={() => { void cancelQuant(detail.repoId, state) }}
                            data-testid={`local-ai-discover-cancel-${option.quant}`}
                          />
                        </span>
                      ) : resolveCodevalancheDesktopLocalAiDiscoverQuantOffer(state) === "withheld" ? (
                        <StatusPill tone="warning" className={DISCOVER_PILL_CLASS} data-testid={`local-ai-discover-withheld-${option.quant}`}>
                          {settingsT("settings.localModels.discover.cannotStartHereShort")}
                        </StatusPill>
                      ) : !detail.architectureRunnable ? null : !option.sha256 ? (
                        // Astra 91: no dead Download. A file without a published
                        // digest is never downloaded, so the row says why instead.
                        <span className="text-platform-caption text-[var(--cv-fg-muted)]" data-testid={`local-ai-discover-no-digest-${option.quant}`}>
                          {settingsT("settings.localModels.discover.noDigestRefusal")}
                        </span>
                      ) : interrupted ? (
                        <span className="inline-flex items-center gap-2">
                          {interrupted.job?.status === "paused"
                            ? settingsT("settings.localModels.library.paused", { percent: interrupted.job.percent ?? 0 })
                            : interrupted.job?.percent != null ? `${interrupted.job.percent}%` : null}
                          <Button size="sm" variant="outline" disabled={isStartingInstall || cancelingFiles.includes(option.file)}
                            data-testid={`local-ai-discover-continue-${option.quant}`}
                            onClick={() => void installQuant(option, interrupted)}>
                            {settingsT(interrupted.job?.status === "paused" ? "settings.common.resume" : "common.retry")}
                          </Button>
                          <CodevalancheDesktopLocalAiCancelDownloadButton
                            pending={isStartingInstall || cancelingFiles.includes(option.file)}
                            onCancel={() => { void cancelQuant(detail.repoId, interrupted) }}
                            data-testid={`local-ai-discover-cancel-${option.quant}`}
                          />
                        </span>
                      ) : (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-[var(--cv-control-sm)] gap-1 px-2 text-platform-caption"
                          aria-busy={isStartingInstall || undefined}
                          onClick={() => {
                            if (!isStartingInstall) void installQuant(option)
                          }}
                          data-testid={`local-ai-discover-download-${option.quant}`}
                        >
                          {isStartingInstall ? <Spinner className="size-[var(--cv-icon)]" /> : <Download className="size-[var(--cv-icon)]" aria-hidden />}
                          {settingsT("settings.localModels.discover.download")}
                        </Button>
                      )}
                      {state?.job?.status === "failed" && !state.installed && !isStartingInstall ? (
                        <span role="status" className="basis-full break-words text-platform-caption text-[var(--cv-danger)]" data-testid={`local-ai-discover-failed-${option.quant}`}>
                          {humanizeCodevalancheDesktopLocalAiIssue(state.job.error, null) || settingsT("settings.localModels.downloadFailed")}
                        </span>
                      ) : null}
                    </div>
                  )
                })}
                {detail.shardedFileCount > 0 && (
                  <p className="text-platform-caption text-[var(--cv-fg-muted)]">
                    {settingsT("settings.localModels.discover.shardedNote", { count: detail.shardedFileCount })}
                  </p>
                )}
              </div>

              <div className="flex flex-col gap-2">
                <h5 className="text-platform-caption font-semibold text-[var(--cv-fg)]">
                  {settingsT("settings.localModels.discover.detailsHeading")}
                </h5>
                <dl className="grid min-w-0 grid-cols-2 gap-x-3 gap-y-1 text-platform-caption">
                  {detail.parametersLabel && (
                    <>
                      <dt className="text-[var(--cv-fg-muted)]">{settingsT("settings.localModels.discover.detailsParameters")}</dt>
                      <dd className="min-w-0 break-words font-mono text-[var(--cv-fg-secondary)]">{detail.parametersLabel}</dd>
                    </>
                  )}
                  {detail.architecture && (
                    <>
                      <dt className="text-[var(--cv-fg-muted)]">{settingsT("settings.localModels.discover.detailsArchitecture")}</dt>
                      <dd className="min-w-0 break-words font-mono text-[var(--cv-fg-secondary)]">{detail.architecture}</dd>
                    </>
                  )}
                  {detail.contextLength !== null && (
                    <>
                      <dt className="text-[var(--cv-fg-muted)]">{settingsT("settings.localModels.discover.detailsContext")}</dt>
                      <dd className="min-w-0 break-words font-mono text-[var(--cv-fg-secondary)]">{detail.contextLength.toLocaleString(readCodevalancheStudioFormattingLocale())}</dd>
                    </>
                  )}
                  <dt className="text-[var(--cv-fg-muted)]">{settingsT("settings.localModels.discover.detailsFormat")}</dt>
                  <dd className="min-w-0 break-words font-mono text-[var(--cv-fg-secondary)]">GGUF</dd>
                  {detail.licenseId && (
                    <>
                      <dt className="text-[var(--cv-fg-muted)]">{settingsT("settings.localModels.discover.detailsLicense")}</dt>
                      <dd className="font-mono text-[var(--cv-fg-secondary)]">
                        {detail.licenseLink ? (
                          <a href={detail.licenseLink} target="_blank" rel="noreferrer noopener" className="underline decoration-dotted">
                            {detail.licenseId}
                          </a>
                        ) : detail.licenseId}
                      </dd>
                    </>
                  )}
                  {detail.mmprojFiles.length > 0 && (
                    <>
                      <dt className="text-[var(--cv-fg-muted)]">{settingsT("settings.localModels.discover.detailsVisionAdapter")}</dt>
                      <dd className="text-[var(--cv-fg-secondary)]">{settingsT("settings.localModels.discover.visionAdapterUpstream")}</dd>
                    </>
                  )}
                </dl>
              </div>

              {detail.readmeMarkdown && (
                <div className="flex flex-col gap-2">
                  <h5 className="text-platform-caption font-semibold text-[var(--cv-fg)]">{settingsT("settings.localModels.discover.readmeHeading")}</h5>
                  <div className="flex min-w-0 flex-col gap-2 [overflow-wrap:anywhere]" data-testid="local-ai-discover-readme">{renderCodevalancheDiscoverReadme(detail.readmeMarkdown)}</div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
