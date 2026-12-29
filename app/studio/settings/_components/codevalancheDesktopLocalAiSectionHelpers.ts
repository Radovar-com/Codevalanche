import { PackReady, PackRefused } from "../../../../lib/generated/contracts/maintenance-replies.ts"
/**
 * Pure presentation helpers for the Local Models settings section. No React,
 * no fetch — everything here is unit-testable with plain inputs.
 */

// The .ts extension is load-bearing: tests load this module directly under
// node --experimental-strip-types, which resolves no extensionless specifiers.
import { CODEVALANCHE_ROUTE_NO_LIMIT, codevalancheRouteFetch } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { formatCodevalancheDesktopLocalAiJobBytes } from "./codevalancheDesktopLocalAiRowRuntimeControls.ts"
import { buildCodevalancheDesktopLocalAiInferenceRuntimeInstallRequest } from "../../../../lib/desktop/codevalancheDesktopLocalAiInferenceRuntimeContract.ts"
import { translateCodevalancheSettings as settingsT } from "../../../../lib/localization/codevalancheSettingsLocalization.ts"
import { codevalancheDesktopLocalAiErrorInfo, presentCodevalancheDesktopLocalAiError } from "../../../../lib/ui/settings/codevalancheDesktopLocalAiErrorPresentation.ts"
import { translateCodevalancheStudio as studioT } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { localizeCodevalancheFailure } from "../../../../lib/localization/codevalancheLocalizedFailure.ts"
import {
  detectCodevalancheDesktopLocalAiDiskFull,
  isCodevalancheDesktopLocalAiLaunchOfferable,
  resolveCodevalancheDesktopLocalAiDiskFullShortfallBytes,
  type CodevalancheDesktopLocalAiLaunchQualification,
} from "../../../../lib/desktop/local-models/index.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

const BYTES_PER_GB = 1024 * 1024 * 1024

function formatGbOneDecimal(bytes: number): string {
  const gb = bytes / BYTES_PER_GB
  const rounded = Math.max(0.1, Math.round(gb * 10) / 10)
  return rounded.toFixed(1)
}

/**
 * Maps raw engine/availability error strings to sentences a person can act on.
 * A cause the local-model protocol names (Astra 110 error codes) uses the
 * central localized message. Other machine text selects a contextual fallback;
 * it never becomes copy. A `null` fallback returns null instead, so a caller can
 * keep the raw text behind Details (R3-9). A cause retrying cannot fix gets no
 * retry advice.
 */
export function humanizeCodevalancheDesktopLocalAiIssue(
  raw: string | null | undefined,
  fallback: string | null = settingsT("settings.localModels.issue.generic"),
): string | null {
  if (typeof raw !== "string" || raw.trim().length === 0) return raw ?? null

  // F-05 — detection is delegated so the client humanizer and the server job
  // classifier cannot disagree about what "the disk is full" looks like. The
  // sentence states that the partial download is KEPT, because the bytes really
  // do survive (`transfer.rs` retains the digest-addressed `.part`) and a user
  // who is not told that will delete and restart a multi-gigabyte transfer.
  const diskFull = detectCodevalancheDesktopLocalAiDiskFull(raw)
  if (diskFull) {
    const base = settingsT("settings.localModels.notEnoughDiskSpacePartialKept")
    const missingBytes = resolveCodevalancheDesktopLocalAiDiskFullShortfallBytes(diskFull)
    if (missingBytes !== null) {
      return settingsT("settings.localModels.baseAboutMissingbytesGbMoreNeeded", { base: base, missingBytes: formatGbOneDecimal(missingBytes) })
    }
    return base
  }

  if (/settings_unavailable|Desktop settings are unavailable/i.test(raw)) {
    return settingsT("settings.localModels.desktopSettingsCouldnTBeReadSoNothing")
  }

  if (/network|fetch|socket|timeout|ECONN|ENOTFOUND|offline/i.test(raw)) {
    return settingsT("settings.localModels.downloadInterruptedNoConnectionItResumesWhenYou")
  }

  if (hasNamedCodevalancheDesktopLocalAiCause(raw)) return presentCodevalancheDesktopLocalAiError(raw)
  if (fallback === null) return localizeCodevalancheFailure(raw, "", studioT) || null
  if (/engine_not_supported|not supported on this (?:computer|device|platform)|digest did not match|digest_mismatch/iu.test(raw)) return fallback
  return localizeCodevalancheFailure(raw, `${fallback} ${studioT("studio.failure.retryHint")}`, studioT)
}

/**
 * True when a payload or code carries a cause the shared local-model error
 * table names (busy, unavailable, invalid, corrupt, disk full), as opposed to
 * the generic "failed" that only a contextual sentence can improve on.
 */
function hasNamedCodevalancheDesktopLocalAiCause(value: unknown): boolean {
  return codevalancheDesktopLocalAiErrorInfo(value).messageKey !== "errors.localModels.failed"
}

/** A refused local-model action: the server's named cause first, else the caller's contextual sentence. */
function presentCodevalancheDesktopLocalAiActionFailure(
  payload: { readonly error?: string | null; readonly action?: { readonly message?: string | null } | null },
  raw: string,
  fallback: string,
): string {
  if (hasNamedCodevalancheDesktopLocalAiCause(payload)) return presentCodevalancheDesktopLocalAiError(payload)
  return humanizeCodevalancheDesktopLocalAiIssue(raw, fallback) ?? fallback
}

// ---------------------------------------------------------- model file imports

/**
 * Registry tags minted by the import_model action are shaped
 * `import-xxxxxxxx`. The prefix is the ONLY thing that separates an imported
 * model from a catalog one in the installed listing, so the predicate lives
 * here where both the section and its tests can hold it to the same string.
 */
const CODEVALANCHE_DESKTOP_LOCAL_AI_IMPORTED_TAG_PREFIX = "import-"

export function isCodevalancheDesktopLocalAiImportedModel(model: { readonly tag: string }): boolean {
  return model.tag.startsWith(CODEVALANCHE_DESKTOP_LOCAL_AI_IMPORTED_TAG_PREFIX)
}

/** The My Models pane is a library, so catalog rows are meaningful only once
 * their artifact is present on disk. Keep this predicate centralized so a
 * future catalog consumer cannot accidentally reintroduce install-only rows.
 */
export function extractCodevalancheDesktopLocalAiInstalledModels<
  TModel extends { readonly installed: boolean },
>(models: readonly TModel[]): readonly TModel[] {
  return models.filter((model) => model.installed)
}

/**
 * Downloads still on their way into the library (R3 F5, lot C · C2).
 *
 * The library above keeps only what is installed, so a download started
 * anywhere else — the setup guide's "Free model on this computer" row — had no
 * row in Settings at all: no progress, no Pause, no Cancel, while 15 GB came
 * down. These are the catalog models with a download running, waiting, paused
 * or failed and nothing installed yet. They are not offers (a model nobody
 * started stays in Discover); they render with the same row, whose job
 * controls already offer Pause, Resume, Cancel and Retry. A finished or
 * cancelled job is not a download any more, and an installed model whose
 * update is in flight already shows that job on its own library row.
 */
export function extractCodevalancheDesktopLocalAiDownloadingModels<
  TModel extends { readonly modelId: string; readonly installed: boolean },
>(
  models: readonly TModel[],
  jobs: readonly { readonly modelId: string; readonly status: string }[],
): readonly TModel[] {
  const downloading = new Set(jobs
    .filter((job) => job.status === "queued" || job.status === "running"
      || job.status === "paused" || job.status === "failed")
    .map((job) => job.modelId))
  return models.filter((model) => !model.installed && downloading.has(model.modelId))
}

const LOCAL_MODEL_ID_PREFIX = "creator-local:"

/**
 * #145 (live register, 12 Oct 2026): the saved default for new conversations
 * can name a local model this PC no longer has -- the reference profile kept
 * three -- and nothing said so. This names it, by tag, so the section can say it
 * and open the list of installed models. Null for a cloud model, an installed
 * one, or before the status has said what is installed; an engine that answers
 * nothing and lists nothing is no evidence either. Read only: the saved setting
 * changes on the person's own choice, never here.
 */
export function findCodevalancheDesktopLocalAiMissingDefaultModelTag(input: {
  readonly defaultModelId: string | null | undefined
  readonly status: { readonly available: boolean; readonly installedModelIds: readonly string[] } | null
  readonly installedModelIds: readonly string[]
}): string | null {
  const tagOf = (modelId: string) => modelId.trim().startsWith(LOCAL_MODEL_ID_PREFIX) ? modelId.trim().slice(LOCAL_MODEL_ID_PREFIX.length) : ""
  const tag = tagOf(input.defaultModelId ?? "")
  if (!tag || !input.status) return null
  const installed = new Set([...input.status.installedModelIds, ...input.installedModelIds].map(tagOf).filter(Boolean))
  if (!input.status.available && installed.size === 0) return null
  return installed.has(tag) ? null : tag
}

/**
 * What Discover offers for ONE file (lot C · C2): a file the engine would not
 * start on this computer gets no Download, only a short "can't run here yet".
 * `installed` and `downloading` keep their own chips; the My Models row of an
 * installed file carries its own explanation.
 */
export type CodevalancheDesktopLocalAiDiscoverQuantOffer = "installed" | "downloading" | "withheld" | "download"

type CodevalancheDesktopLocalAiDiscoverQuantStateLike = {
  readonly installed?: boolean
  readonly job?: { readonly status: string } | null
  readonly launchQualification?: CodevalancheDesktopLocalAiLaunchQualification
} | null | undefined

export function resolveCodevalancheDesktopLocalAiDiscoverQuantOffer(
  state: CodevalancheDesktopLocalAiDiscoverQuantStateLike,
): CodevalancheDesktopLocalAiDiscoverQuantOffer {
  if (state?.installed) return "installed"
  if (state?.job && (state.job.status === "queued" || state.job.status === "running")) return "downloading"
  return isCodevalancheDesktopLocalAiLaunchOfferable(state?.launchQualification) ? "download" : "withheld"
}

/**
 * The one note above Discover's download options that says WHY files are not
 * offered (lot C · C2): `not_admitted` is certain, `unverified` means this
 * computer could not be read. Installed files are left to their own row.
 */
export function resolveCodevalancheDesktopLocalAiDiscoverLaunchNotice(
  states: readonly NonNullable<CodevalancheDesktopLocalAiDiscoverQuantStateLike>[],
): "settings.localModels.discover.cannotStartHere" | "settings.localModels.discover.launchUnchecked" | null {
  const withheld = states.filter((state) => resolveCodevalancheDesktopLocalAiDiscoverQuantOffer(state) === "withheld")
  if (withheld.some((state) => state.launchQualification === "not_admitted")) {
    return "settings.localModels.discover.cannotStartHere"
  }
  if (withheld.some((state) => state.launchQualification === "unverified")) {
    return "settings.localModels.discover.launchUnchecked"
  }
  return null
}

export type CodevalancheDesktopLocalAiEngineInstallResponse = {
  readonly ok?: boolean
  readonly error?: string | null
  readonly action?: { readonly ok?: boolean; readonly message?: string | null } | null
}

/** Returns the engine-install refusal, if any, before a dependent model
 * download is attempted. A successful envelope and action returns null.
 */
export function getCodevalancheDesktopLocalAiEngineInstallError(input: {
  readonly responseOk: boolean
  readonly payload: CodevalancheDesktopLocalAiEngineInstallResponse
}): string | null {
  if (!input.responseOk || input.payload.ok !== true || input.payload.action?.ok === false) {
    const fallback = settingsT("settings.localModels.engineInstallFailed")
    return presentCodevalancheDesktopLocalAiActionFailure(input.payload, input.payload.action?.message || input.payload.error || fallback, fallback)
  }
  return null
}

// ------------------------------------------------- inference runtime install

/** The authenticated route that owns runtime-pack consent and activation. */
const CODEVALANCHE_DESKTOP_RUNTIME_PACKS_ROUTE = codevalancheRoutePath("/api/codevalanche-desktop/runtime-packs")

/**
 * Installs the signed llama runtime pack — RC-1 / HANDOFF item 9.
 *
 * Deliberately thin: the pack id comes from the shared constant rather than
 * being composed here, and the existing authenticated route keeps the whole
 * install authority (allowlist, signature, verified activation, anti-rollback).
 * This mirrors the one caller that already existed for `codex-cli-win32-x64` in
 * `CodevalancheDesktopCliQualificationPanel.tsx`.
 *
 * An envelope that says `ok: false` on an HTTP 200 is a FAILURE: the route
 * reports refusals in the body, and treating the transport status as the verdict
 * is how a signature refusal would read as a successful install.
 */
export async function installCodevalancheDesktopLocalAiInferenceRuntime(input: {
  readonly fetchImpl?: typeof fetch
}): Promise<{ readonly ok: boolean; readonly error: string | null; readonly errorCode?: string | null }> {
  const fetchImpl = input.fetchImpl ?? codevalancheRouteFetch
  try {
    const response = await fetchImpl(CODEVALANCHE_DESKTOP_RUNTIME_PACKS_ROUTE, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildCodevalancheDesktopLocalAiInferenceRuntimeInstallRequest()),
      // A download of the local inference runtime: no limit, a timeout would call a running install "failed".
      ...CODEVALANCHE_ROUTE_NO_LIMIT,
    })
    const body: unknown = await response.json().catch(() => null)
    if (response.ok && PackReady.pick({ ok: true }).safeParse(body).data?.ok === true) {
      return { ok: true, error: null, errorCode: null }
    }
    const errorCode = PackRefused.pick({ error: true }).safeParse(body).data?.error || null
    return {
      ok: false,
      error: presentCodevalancheDesktopLocalAiError(body),
      errorCode,
    }
  } catch (error) {
    return {
      ok: false,
      error: presentCodevalancheDesktopLocalAiError(error),
      errorCode: "runtime_pack_offline",
    }
  }
}

export type CodevalancheDesktopLocalAiReadmeTable = {
  readonly header: readonly string[]
  readonly rows: readonly (readonly string[])[]
}

function decodeCodevalancheReadmeEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    // Last: "&amp;lt;" is the text "&lt;", not a "<".
    .replace(/&amp;/gi, "&")
}

// A model card is somebody else's text, up to 8 MB of it. Everything here reads it once: a mark that never closes
// takes the rest of the text in one match ("|$"), because no later mark of that kind can close either.

const README_MARKUP_PASSES = 16

/**
 * What is left around removed markup can join into new markup, so this repeats until nothing changes. Only a text
 * built for it needs more than a few passes; that one loses its "<" instead, and no markup is left in it either.
 */
function removeCodevalancheReadmeMarkup(value: string, remove: (text: string) => string): string {
  for (let pass = 0; pass < README_MARKUP_PASSES; pass += 1) {
    const next = remove(value)
    if (next === value) return value
    value = next
  }
  return value.replace(/</g, "")
}

export function removeCodevalancheReadmeComments(text: string): string {
  return text.replace(/<!--[\s\S]*?(-->|$)/g, (all, end: string) => end ? "" : all)
}

function removeCodevalancheReadmeTags(text: string): string {
  return text.replace(/<[^>]+(>|$)/g, (all, end: string) => end ? "" : all)
}

function removeCodevalancheReadmeScripts(text: string): string {
  const unclosed = new Set<string>()
  let kept = ""
  let from = 0
  const opening = /<(script|style)\b/gi
  for (let match = opening.exec(text); match; match = opening.exec(text)) {
    const name = match[1]!.toLowerCase()
    if (unclosed.has(name)) continue
    const tagEnd = text.indexOf(">", opening.lastIndex)
    if (tagEnd < 0) break
    const closing = name === "script" ? /<\/script>/gi : /<\/style>/gi
    closing.lastIndex = tagEnd + 1
    if (!closing.test(text)) { unclosed.add(name); continue }
    kept += text.slice(from, match.index)
    from = opening.lastIndex = closing.lastIndex
  }
  return kept + text.slice(from)
}

/** The inside of each closed element with one of these names ("th|td"), in order. */
function readCodevalancheReadmeElements(text: string, names: string): { readonly name: string; readonly inside: string }[] {
  const element = new RegExp(`<(${names})\\b[^>]*(?:>([\\s\\S]*?)(?:(</(?:${names})>)|$)|$)`, "gi")
  return Array.from(text.matchAll(element)).flatMap(([, name, inside, end]) => end ? [{ name: name!.toLowerCase(), inside: inside ?? "" }] : [])
}

function stripCodevalancheReadmeCellMarkup(value: string): string {
  const withoutComments = removeCodevalancheReadmeMarkup(value, removeCodevalancheReadmeComments)
  const withoutScripts = removeCodevalancheReadmeMarkup(withoutComments, removeCodevalancheReadmeScripts)
  return decodeCodevalancheReadmeEntities(
    removeCodevalancheReadmeMarkup(withoutScripts.replace(/<br\s*\/?>/gi, "\n"), removeCodevalancheReadmeTags)
      .replace(/[ \t]+/g, " ")
      .split("\n")
      .map((line) => line.trim())
      .join("\n")
      .trim(),
  )
}

function parseCodevalancheDiscoverPipeTable(markdown: string): CodevalancheDesktopLocalAiReadmeTable | null {
  const lines = markdown
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("|"))
  if (lines.length === 0) return null
  const rows = lines.map((line) => {
    const content = line.replace(/^\|/u, "").replace(/\|$/u, "")
    return content.split("|").map((cell) => stripCodevalancheReadmeCellMarkup(cell))
  })
  if (rows.length === 0 || rows[0]!.length === 0) return null
  const hasSeparator = rows.length > 1 && rows[1]!.every((cell) => /^:?-{3,}:?$/u.test(cell))
  return {
    header: rows[0]!,
    rows: rows.slice(hasSeparator ? 2 : 1),
  }
}

/** Parses the small HTML/pipe table dialect commonly emitted by model cards.
 * It returns text only; attributes, scripts, styles and unknown tags never
 * reach the renderer.
 */
export function parseCodevalancheDiscoverReadmeTable(markdown: string): CodevalancheDesktopLocalAiReadmeTable | null {
  if (!/<table\b/i.test(markdown)) return parseCodevalancheDiscoverPipeTable(markdown)
  const table = readCodevalancheReadmeElements(markdown, "table")[0]
  if (!table) return null
  const parsedRows = readCodevalancheReadmeElements(table.inside, "tr").map((row) => {
    const cells = readCodevalancheReadmeElements(row.inside, "th|td")
    return {
      hasHeaderCell: cells.some((cell) => cell.name === "th"),
      cells: cells.map((cell) => stripCodevalancheReadmeCellMarkup(cell.inside)),
    }
  }).filter((row) => row.cells.length > 0)
  if (parsedRows.length === 0) return null
  const explicitHeaderIndex = parsedRows.findIndex((row) => row.hasHeaderCell)
  const headerIndex = explicitHeaderIndex >= 0 ? explicitHeaderIndex : 0
  return {
    header: parsedRows[headerIndex]!.cells,
    rows: parsedRows.filter((_, index) => index !== headerIndex).map((row) => row.cells),
  }
}

export type CodevalancheDesktopLocalAiInitialLoadBannerState = "failed" | "slow" | "none"

/**
 * What the top-of-section banner should say about the FIRST Local AI status
 * load, distinguishing "genuinely failed" from "still working, slow".
 *
 * The stall timer (armed at mount, fires a fixed delay after the first load
 * has not yet settled) used to be read as failure on its own: `loadStalled &&
 * !status` showed "Settings couldn't load" with a Retry action for a load
 * that was simply SLOW — a cold engine-control spawn, a cold hardware probe,
 * a cold Rust registry read — and went on to succeed a few seconds later.
 * Because the section also renders "My Models" from `status` alone, the same
 * false alarm blanked the installed list to "Nothing installed yet" while
 * models were, in fact, already on disk.
 *
 * A real failure is `hasError`: set only when the fetch actually settled with
 * a non-ok envelope or rejected. That state alone earns the alarming banner
 * and its Retry action — retrying can plausibly help. Stalled-but-still-
 * in-flight earns a calmer "still loading" row with no Retry framing, because
 * the request already in flight is doing everything a fresh one would.
 */
export function resolveCodevalancheDesktopLocalAiInitialLoadBannerState(input: {
  readonly hasStatus: boolean
  readonly hasError: boolean
  readonly loadStalled: boolean
}): CodevalancheDesktopLocalAiInitialLoadBannerState {
  if (input.hasStatus) return "none"
  if (input.hasError) return "failed"
  if (input.loadStalled) return "slow"
  return "none"
}

export type CodevalancheDesktopLocalAiImportPathVerdict =
  | { readonly ok: true; readonly sourcePath: string }
  | { readonly ok: false; readonly error: string }

/** The typed path without the quotes that Windows' own "Copy as path" puts around it. */
function cleanCodevalancheDesktopLocalAiImportPath(rawPath: string): string {
  const path = rawPath.trim()
  return path.length > 1 && path.startsWith('"') && path.endsWith('"') ? path.slice(1, -1).trim() : path
}

/**
 * Client-side refusals that never deserve a round-trip: an empty path and a
 * file that is not a .gguf. Everything else (existence, readability, GGUF
 * magic) is the backend's verdict — the disk is its authority, not ours.
 */
export function validateCodevalancheDesktopLocalAiImportPath(rawPath: string): CodevalancheDesktopLocalAiImportPathVerdict {
  const sourcePath = cleanCodevalancheDesktopLocalAiImportPath(rawPath)
  if (sourcePath.length === 0) {
    return { ok: false, error: settingsT("settings.localModels.enterFullGgufPath") }
  }
  if (!sourcePath.toLowerCase().endsWith(".gguf")) {
    return { ok: false, error: settingsT("settings.localModels.onlyGgufFiles") }
  }
  return { ok: true, sourcePath }
}

export type CodevalancheDesktopLocalAiImportRequestBody = {
  readonly action: "import_model"
  readonly sourcePath: string
  readonly label?: string
}

/**
 * Builds the import_model POST body. The label key is OMITTED (not sent
 * blank) when the user typed nothing, so the backend's own default naming
 * applies instead of an empty string. No confirmationToken on purpose: import
 * is an additive local action.
 */
export function buildCodevalancheDesktopLocalAiImportRequestBody(
  sourcePath: string,
  label?: string | null,
): CodevalancheDesktopLocalAiImportRequestBody {
  const trimmedLabel = typeof label === "string" ? label.trim() : ""
  return {
    action: "import_model",
    sourcePath: cleanCodevalancheDesktopLocalAiImportPath(sourcePath),
    ...(trimmedLabel.length > 0 ? { label: trimmedLabel } : {}),
  }
}

export type CodevalancheDesktopLocalAiImportOutcome =
  | { readonly ok: true; readonly notice: string }
  | { readonly ok: false; readonly error: string }

/**
 * Maps the import_model response to exactly one of the section's two banners.
 * Failure wins whenever the transport, the envelope, or the action itself says
 * so; the shared humanizer selects a localized sentence from the server cause.
 */
export function mapCodevalancheDesktopLocalAiImportResponse(input: {
  readonly responseOk: boolean
  readonly payload: {
    readonly ok?: boolean
    readonly error?: string | null
    readonly action?: { readonly ok?: boolean; readonly message?: string | null } | null
  }
}): CodevalancheDesktopLocalAiImportOutcome {
  const failed =
    !input.responseOk || input.payload.ok === false || input.payload.action?.ok === false
  if (failed) {
    const fallback = settingsT("settings.localModels.couldNotImportThatModelFile")
    const raw = input.payload.error || input.payload.action?.message || fallback
    return { ok: false, error: presentCodevalancheDesktopLocalAiActionFailure(input.payload, raw, fallback) }
  }
  return {
    ok: true,
    notice: input.payload.action?.message || settingsT("settings.localModels.imported"),
  }
}

export type CodevalancheDesktopLocalAiProducerGroupKey = "qwen" | "deepseek" | "gemma" | "other"

export type CodevalancheDesktopLocalAiProducerGroup<TModel> = {
  readonly key: CodevalancheDesktopLocalAiProducerGroupKey
  readonly name: string
  readonly meta: string | null
  readonly monogramColor: string
  readonly models: readonly TModel[]
}

const PRODUCER_GROUP_PRESENTATION: Record<
  CodevalancheDesktopLocalAiProducerGroupKey,
  { readonly name: string; readonly meta: string | null; readonly monogramColor: string }
> = {
  qwen: { name: "Qwen", meta: "Alibaba", monogramColor: "#6d28d9" },
  deepseek: { name: "DeepSeek", meta: null, monogramColor: "#1d4ed8" },
  gemma: { name: "Google — Gemma", meta: null, monogramColor: "#0f766e" },
  other: { name: "settings.localModels.otherModels", meta: null, monogramColor: "#475569" },
}

function resolveProducerGroupKey(tag: string): CodevalancheDesktopLocalAiProducerGroupKey {
  const normalized = tag.toLowerCase()
  if (normalized.startsWith("qwen")) return "qwen"
  if (normalized.startsWith("deepseek")) return "deepseek"
  if (normalized.startsWith("gemma")) return "gemma"
  return "other"
}

/**
 * Family key for a model that did NOT come from the compiled catalog (a
 * discovery install), whose tag is publisher-prefixed
 * (`lmstudio-community.gemma-4-…`). The GGUF architecture is the strongest
 * fact when the receipt carries one; the tag substring is the fallback, and
 * anything unrecognized lands honestly in "other" with the neutral mark.
 */
function resolveCodevalancheDesktopLocalAiFamilyKey(input: {
  readonly tag: string
  readonly architecture?: string | null
}): CodevalancheDesktopLocalAiProducerGroupKey {
  const architecture = input.architecture?.toLowerCase() ?? ""
  if (architecture.startsWith("qwen")) return "qwen"
  if (architecture.startsWith("gemma")) return "gemma"
  if (architecture.startsWith("deepseek")) return "deepseek"
  const tag = input.tag.toLowerCase()
  if (tag.includes("qwen")) return "qwen"
  if (tag.includes("deepseek")) return "deepseek"
  if (tag.includes("gemma")) return "gemma"
  return "other"
}

/** Same family answer for a Discover row, keyed on repo id + display name. */
export function resolveCodevalancheDesktopLocalAiDiscoverFamilyKey(input: {
  readonly repoId: string
  readonly name?: string | null
  readonly architecture?: string | null
}): CodevalancheDesktopLocalAiProducerGroupKey {
  return resolveCodevalancheDesktopLocalAiFamilyKey({
    tag: `${input.repoId} ${input.name ?? ""}`,
    architecture: input.architecture ?? null,
  })
}

/**
 * Groups catalog models by producer, preserving the catalog's own ordering
 * both across groups (first appearance wins) and within each group.
 */
export function groupCodevalancheDesktopLocalAiModelsByProducer<TModel extends { readonly tag: string }>(
  models: readonly TModel[],
): readonly CodevalancheDesktopLocalAiProducerGroup<TModel>[] {
  const buckets = new Map<CodevalancheDesktopLocalAiProducerGroupKey, TModel[]>()
  for (const model of models) {
    const key = resolveProducerGroupKey(model.tag)
    const bucket = buckets.get(key)
    if (bucket) bucket.push(model)
    else buckets.set(key, [model])
  }
  return Array.from(buckets.entries()).map(([key, groupModels]) => {
    const presentation = PRODUCER_GROUP_PRESENTATION[key]
    return {
      key,
      ...presentation,
      name: key === "other" ? settingsT("settings.localModels.otherModels") : presentation.name,
      models: groupModels,
    }
  })
}

// ------------------------------------------------------------- browse (index)

/**
 * The slice of a signed model-index entry that Browse renders. Declared
 * structurally rather than imported from
 * `lib/desktop/local-models/codevalancheDesktopLocalModelIndex` so this client-bundled module
 * never pulls a file that touches node:fs; the real
 * `CodevalancheLocalModelIndexEntry` satisfies this shape as-is.
 *
 * THE INDEX IS NOT AN ALLOWLIST. These entries decorate catalog rows that
 * already exist — they never add, remove or gate one, and an absent index
 * (null prop) renders Browse exactly as it rendered before the index existed.
 */
export type CodevalancheDesktopLocalAiBrowseIndexEntry = {
  readonly id: string
  readonly tag: string
  readonly modelId: string
  readonly label: string
  readonly sizeBytes: number
  readonly quant: string
  readonly license: string
  readonly emitsReasoningChannel: boolean
}

/** Mirrors `CodevalancheDesktopLocalModelHardwareVerdict` without the server import. */
export type CodevalancheDesktopLocalAiBrowseHardwareVerdict = "runnable" | "unverified" | "insufficient"

export type CodevalancheDesktopLocalAiBrowseRow = {
  readonly sizeLabel: string
  readonly license: string
  readonly quant: string
  readonly thinkingBadge: boolean
  readonly recommendedBadge: boolean
}

/**
 * Finds the index entry for a catalog row, keyed STRICTLY by `modelId` — the
 * one identity the catalog and the index share. Tags and ids are never used as
 * fallbacks: a partial match would decorate a row with another model's facts.
 */
export function matchCodevalancheDesktopLocalAiIndexEntry<TEntry extends { readonly modelId: string }>(
  entries: readonly TEntry[] | null | undefined,
  modelId: string,
): TEntry | null {
  if (!entries) return null
  return entries.find((entry) => entry.modelId === modelId) ?? null
}

/**
 * Everything a catalog row's Browse decoration shows, or `null` for "decorate
 * nothing". Null in → null out: without an index entry the row renders exactly
 * as it does today, no chips and no badges — even on runnable hardware,
 * because a badge with no facts line to live on would be the index acting as
 * a gate. The recommended badge itself derives ONLY from the payload's own
 * hardware verdict; the index never influences it.
 */
export function buildCodevalancheDesktopLocalAiBrowseRow(
  entry: CodevalancheDesktopLocalAiBrowseIndexEntry | null | undefined,
  hardwareVerdict: CodevalancheDesktopLocalAiBrowseHardwareVerdict | null | undefined,
): CodevalancheDesktopLocalAiBrowseRow | null {
  if (!entry) return null
  return {
    sizeLabel: formatCodevalancheDesktopLocalAiJobBytes(entry.sizeBytes),
    license: entry.license,
    quant: entry.quant,
    thinkingBadge: entry.emitsReasoningChannel === true,
    recommendedBadge: hardwareVerdict === "runnable",
  }
}

// ---------------------------------------------------------------------------
// The composer must hear about the engine, not only about the files
// ---------------------------------------------------------------------------

/** The event the composer's model catalog listens for (`AgentChatContainer`). */
export const CODEVALANCHE_DESKTOP_LOCAL_AI_MODELS_CHANGED_EVENT = "codevalanche-desktop-local-ai-models-changed"

const LOCAL_AI_LIFECYCLE_ACTIONS: ReadonlySet<string> = new Set(["start_model", "stop_model", "restart_engine", "recover_runtime"])

/** Start, Stop, Restart engine, Recover: the actions that move the engine's model list. */
export function isCodevalancheDesktopLocalAiLifecycleAction(action: string): boolean {
  return LOCAL_AI_LIFECYCLE_ACTIONS.has(action)
}

/**
 * Should the composer re-read its catalog because of what this action did?
 *
 * Remove, set_default, import and a finished download already announce. Start,
 * Stop, Restart engine and Recover did not, though they are exactly what makes
 * the engine's model list true or false: QA (Windows, 1.1.19) pressed Start and
 * the picker kept the list read while the engine was down. Announced whether the
 * action succeeded or failed (a failed Start can still have started the engine).
 * A Start answered 202 has not changed anything yet; the runtime transition
 * below announces it when it does.
 */
export function shouldAnnounceCodevalancheDesktopLocalAiModelsChangedAfterAction(
  action: string,
  response: { readonly status: number } | null,
): boolean {
  return isCodevalancheDesktopLocalAiLifecycleAction(action) && response?.status !== 202
}

export type CodevalancheDesktopLocalAiRuntimeObservation = {
  readonly status: string
  readonly engineReachable: boolean
  readonly modelReady: boolean
}

const SETTLED_RUNTIME_STATUSES: ReadonlySet<string> = new Set(["installed_stopped", "ready", "error", "recovery_required"])

/**
 * What a status read means for the rest of the page, given the one before it.
 *
 * - `modelsChanged`: the engine came up or went away, or a load / unload ended.
 *   This is how a Start that took minutes (answered 202) reaches the composer.
 *   Nothing is announced for the first observation, for `starting`/`stopping`,
 *   or for a read that changed nothing.
 * - `clearLifecycleError`: the model is ready, so a failure a lifecycle action
 *   left on screen is out of date. Only the caller knows whether the line on
 *   screen is such a failure; this only says the evidence has arrived.
 */
export function resolveCodevalancheDesktopLocalAiRuntimeObservation(
  previous: CodevalancheDesktopLocalAiRuntimeObservation | null,
  next: CodevalancheDesktopLocalAiRuntimeObservation,
): { readonly modelsChanged: boolean; readonly clearLifecycleError: boolean } {
  const ready = next.engineReachable && next.modelReady && (next.status === "ready" || next.status === "busy")
  if (previous === null) return { modelsChanged: false, clearLifecycleError: ready }
  const reachabilityMoved = previous.engineReachable !== next.engineReachable
  const settledMoved = previous.status !== next.status && SETTLED_RUNTIME_STATUSES.has(next.status)
  return { modelsChanged: reachabilityMoved || settledMoved, clearLifecycleError: ready }
}
