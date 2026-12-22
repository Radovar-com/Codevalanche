import { getEnvironment } from '../../config/environment.ts'
import { formatCodevalancheLocalModelDisplayName } from "./codevalancheLocalModelDisplayName.ts"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { readFileForUpdateSync, writeFileAtomicDurableSync, isMissingFsError, quarantineUnreadableFileSync } from "../../../desktop/bridge/durable-file-io.mjs"

import type { CodevalancheDesktopLocalAiCatalogModel } from "../codevalancheDesktopLocalAiCatalog.ts"
import { CODEVALANCHE_ENGINE_SUPPORTED_ARCHITECTURES, isLocalModelCompanion } from "./codevalancheDesktopManagedLocalEngineSupportedArchitectures.ts"
import { resolveCodevalancheDesktopLocalAiLaunchQualification } from "./codevalancheDesktopLocalAiLaunchQualification.ts"
import { resolveCodevalancheManagedLocalEnginePaths } from "./codevalancheDesktopManagedLocalEngineConfig.ts"
import {
  buildHuggingFaceResolveUrlAtRevision,
  isCodevalancheImmutableArtifactRevision,
} from "./codevalancheDesktopManagedLocalEngineHttp.ts"
import { splitCodevalancheBrowseRepoId, isCodevalancheBrowseRepoId } from "./codevalancheDesktopLocalAiBrowse.ts"

/**
 * The durable register of models installed FROM DISCOVERY (LM Studio parity,
 * 20260829): one JSON file under the user-data root holding, per model, the
 * exact validated artifact a pull carries to the engine — repo, file, quant,
 * digest, size, immutable revision, license. It exists because a download
 * must survive an app restart AS a download: the engine's `.part` staging
 * survives on disk, and this register is what lets a fresh process re-issue
 * the same `/api/pull` body and resume instead of orphaning the bytes.
 *
 * It is deliberately NOT the F1 registry: the registry records installed
 * bytes it verified; this register records an INTENT whose bytes the engine's
 * transfer lane verifies. After publish, the store receipt (`model.json`,
 * `source: "discovery"`) is the installation record of truth — this register
 * keeps only the provenance needed for resume, re-download and updates.
 */
export type CodevalancheDesktopLocalAiBrowseInstallSpec = {
  readonly modelId: string
  readonly tag: string
  readonly id: string
  readonly repoId: string
  readonly file: string
  readonly quant: string
  readonly sha256: string
  readonly sizeBytes: number
  /** Immutable Git commit of the repo the artifact was resolved against. */
  readonly revision: string
  readonly displayName: string
  readonly url: string
  readonly architecture: string | null
  readonly contextLength: number | null
  readonly licenseId: string | null
  readonly emitsReasoningChannel: boolean
  /** Observable capability chips captured from the repo facts at install. */
  readonly capabilities: readonly CodevalancheDesktopLocalAiBrowseInstallCapability[]
  readonly registeredAt: string
}

type CodevalancheDesktopLocalAiBrowseInstallCapability =
  | "vision"
  | "tools"
  | "reasoning"
  | "embedding"

export type CodevalancheDesktopLocalAiBrowseArtifactInput = {
  readonly repoId: string
  readonly file: string
  readonly quant: string
  readonly sha256: string
  readonly sizeBytes: number
  readonly revision: string
  readonly displayName: string
  readonly architecture: string | null
  readonly contextLength: number | null
  readonly licenseId: string | null
  readonly emitsReasoningChannel?: boolean
  readonly capabilities?: readonly string[]
}

function normalizeCapabilities(
  raw: readonly string[] | undefined,
): readonly CodevalancheDesktopLocalAiBrowseInstallCapability[] {
  if (!Array.isArray(raw)) return []
  const allowed: readonly CodevalancheDesktopLocalAiBrowseInstallCapability[] = [
    "vision",
    "tools",
    "reasoning",
    "embedding",
  ]
  return allowed.filter((capability) => raw.includes(capability))
}

export type CodevalancheDesktopLocalAiBrowseArtifactRefusal = {
  readonly ok: false
  readonly code:
    | "browse_repo_invalid"
    | "browse_file_invalid"
    | "browse_quant_invalid"
    | "browse_sha256_invalid"
    | "browse_size_invalid"
    | "browse_revision_invalid"
    | "browse_display_name_invalid"
    | "browse_architecture_unsupported"
    | "browse_launch_unreviewed"
  readonly message: string
}

export type CodevalancheDesktopLocalAiBrowseArtifactAcceptance = {
  readonly ok: true
  readonly spec: CodevalancheDesktopLocalAiBrowseInstallSpec
}

const BROWSE_INSTALLS_FILE = "codevalanche-local-ai-browse-installs.json"
const BROWSE_INSTALLS_FORMAT = "codevalanche-local-ai-browse-installs/v1"
/** CV-025: the engine host's own cap (1 TiB, `MAX_ARTIFACT_SIZE_BYTES`), refused here first. */
export const CODEVALANCHE_BROWSE_INSTALL_MAX_SIZE_BYTES = 1024 ** 4
const MAX_SAFE_SIZE_BYTES = CODEVALANCHE_BROWSE_INSTALL_MAX_SIZE_BYTES

function sanitizeSegment(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-._]+|[-._]+$/g, "")
  return cleaned.length > 0 ? cleaned : "model"
}

function shortDigest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 8)
}

/**
 * Deterministic tag for one (repo, quant) pair, in the registry's record-tag
 * grammar (`name[:variant]`, segments of [a-z0-9._-], 64 chars each). Long
 * coordinates are truncated with a content-derived suffix so two repos can
 * never collide into one tag silently.
 */
export function deriveCodevalancheBrowseInstallTag(repoId: string, quant: string): string {
  const { publisher, name } = splitCodevalancheBrowseRepoId(repoId)
  let base = sanitizeSegment(`${publisher}.${name}`)
  if (base.length > 55) base = `${base.slice(0, 46)}-${shortDigest(repoId)}`
  let variant = sanitizeSegment(quant)
  if (variant.length > 24) variant = `${variant.slice(0, 15)}-${shortDigest(quant)}`
  return `${base}:${variant}`
}

/** Store-directory id, namespaced `hf-` per the engine's pull-artifact law. */
export function deriveCodevalancheBrowseInstallId(repoId: string, quant: string): string {
  const { publisher, name } = splitCodevalancheBrowseRepoId(repoId)
  let id = `hf-${sanitizeSegment(publisher)}-${sanitizeSegment(name)}-${sanitizeSegment(quant)}`
  if (id.length > 120) id = `${id.slice(0, 100)}-${shortDigest(`${repoId}::${quant}`)}`
  return id
}

function refuse(
  code: CodevalancheDesktopLocalAiBrowseArtifactRefusal["code"],
  message: string,
): CodevalancheDesktopLocalAiBrowseArtifactRefusal {
  return { ok: false, code, message }
}

/**
 * Every clause the engine's own `parse_pull_artifact` enforces, enforced here
 * FIRST with a user-comprehensible message — the Rust door stays the
 * authority, this gate keeps honest requests from ever reaching a refusal.
 * The URL is minted, never accepted: `buildHuggingFaceResolveUrlAtRevision`
 * throws without an immutable 40-hex commit, which is the download-source law
 * the catalog already lives by.
 */
export function normalizeCodevalancheDesktopLocalAiBrowseArtifact(
  input: CodevalancheDesktopLocalAiBrowseArtifactInput,
  now: () => Date = () => new Date(),
): CodevalancheDesktopLocalAiBrowseArtifactAcceptance | CodevalancheDesktopLocalAiBrowseArtifactRefusal {
  if (!isCodevalancheBrowseRepoId(input.repoId) || Buffer.byteLength(input.repoId, "utf8") > 160) {
    return refuse("browse_repo_invalid", "The model repository id is not a valid Hugging Face repo.")
  }
  const file = input.file.trim()
  if (
    isLocalModelCompanion(file) ||
    file.length === 0 ||
    file.length > 255 ||
    file.includes("/") ||
    file.includes("\\") ||
    file.startsWith(".") ||
    !/\.gguf$/i.test(file) ||
    /[:*?"<>|]/.test(file) ||
    [...input.file].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  ) {
    return refuse("browse_file_invalid", "The artifact file name is not a plain .gguf file name.")
  }
  if (/-\d{5}-of-\d{5}\.gguf$/i.test(file)) {
    return refuse(
      "browse_file_invalid",
      "This is one part of a split GGUF model. Choose a single-file GGUF; installing all split parts is not supported yet.",
    )
  }
  const quant = input.quant.trim()
  if (quant.length === 0 || quant.length > 32 || !/^[a-z0-9._-]+$/i.test(quant)) {
    return refuse("browse_quant_invalid", "The quantization label is not usable.")
  }
  const sha256 = input.sha256.trim().toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(sha256)) {
    return refuse(
      "browse_sha256_invalid",
      "This file publishes no SHA-256 digest, and Codevalanche never downloads without one.",
    )
  }
  if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes <= 0 || input.sizeBytes > MAX_SAFE_SIZE_BYTES) {
    return refuse("browse_size_invalid", "The artifact size is not a usable byte count.")
  }
  if (!isCodevalancheImmutableArtifactRevision(input.revision)) {
    return refuse(
      "browse_revision_invalid",
      "An exact repository revision is required so the download names immutable bytes.",
    )
  }
  const displayName = input.displayName.trim()
  if (displayName.length === 0 || Buffer.byteLength(displayName, "utf8") > 200) {
    return refuse("browse_display_name_invalid", "The model needs a display name of at most 200 UTF-8 bytes.")
  }
  const architecture = input.architecture?.trim() || null
  if (architecture !== null && !CODEVALANCHE_ENGINE_SUPPORTED_ARCHITECTURES.has(architecture)) {
    return refuse(
      "browse_architecture_unsupported",
      `Codevalanche's built-in engine can't run the ${architecture} architecture yet, so this download is refused instead of landing dead bytes.`,
    )
  }
  // Lot C · C2: a `qwen35` file starts only through a reviewed launch profile
  // for that exact file (engine-control `uses_reviewed_memory_v2`). A file no
  // profile names is refused at start on every computer, so it is refused
  // here, before any byte moves. A reviewed file passes: whether THIS computer
  // may start it needs the hardware answer the Discover pane already shows.
  if (
    architecture !== null
    && resolveCodevalancheDesktopLocalAiLaunchQualification({
      architecture,
      artifactSha256: sha256,
      hardwareFingerprintId: null,
    }) === "not_admitted"
  ) {
    return refuse(
      "browse_launch_unreviewed",
      "Codevalanche can't start this file on any computer yet: models of this kind start only from files that have been tested, and this one hasn't been. The download is refused instead of landing bytes that could not run.",
    )
  }
  const spec: CodevalancheDesktopLocalAiBrowseInstallSpec = {
    modelId: `creator-local:${deriveCodevalancheBrowseInstallTag(input.repoId, quant)}`,
    tag: deriveCodevalancheBrowseInstallTag(input.repoId, quant),
    id: deriveCodevalancheBrowseInstallId(input.repoId, quant),
    repoId: input.repoId,
    file,
    quant,
    sha256,
    sizeBytes: input.sizeBytes,
    revision: input.revision,
    displayName,
    url: buildHuggingFaceResolveUrlAtRevision(input.repoId, file, input.revision),
    architecture,
    contextLength:
      typeof input.contextLength === "number" && Number.isSafeInteger(input.contextLength) && input.contextLength > 0
        ? input.contextLength
        : null,
    licenseId: input.licenseId?.trim() || null,
    emitsReasoningChannel: input.emitsReasoningChannel === true,
    capabilities: normalizeCapabilities(input.capabilities),
    registeredAt: now().toISOString(),
  }
  return { ok: true, spec }
}

// ------------------------------------------------------------------ storage

type BrowseInstallsFile = {
  readonly format: typeof BROWSE_INSTALLS_FORMAT
  readonly installs: readonly CodevalancheDesktopLocalAiBrowseInstallSpec[]
}

const browseInstallsGlobal = globalThis as typeof globalThis & {
  __codevalancheDesktopLocalAiBrowseInstallsCache?: {
    path: string
    mtimeMs: number
    installs: readonly CodevalancheDesktopLocalAiBrowseInstallSpec[]
  } | null
}

export function resolveCodevalancheDesktopLocalAiBrowseInstallsPath(
  env: NodeJS.ProcessEnv = getEnvironment(),
): string {
  return path.join(resolveCodevalancheManagedLocalEnginePaths(env).userDataRoot, BROWSE_INSTALLS_FILE)
}

function readSpec(value: unknown): CodevalancheDesktopLocalAiBrowseInstallSpec | null {
  if (!value || typeof value !== "object") return null
  const record = value as Record<string, unknown>
  const requiredString = (key: string): string | null =>
    typeof record[key] === "string" && (record[key] as string).trim().length > 0
      ? (record[key] as string)
      : null
  const modelId = requiredString("modelId")
  const tag = requiredString("tag")
  const id = requiredString("id")
  const repoId = requiredString("repoId")
  const file = requiredString("file")
  const quant = requiredString("quant")
  const sha256 = requiredString("sha256")
  const revision = requiredString("revision")
  const displayName = requiredString("displayName")
  const url = requiredString("url")
  const registeredAt = requiredString("registeredAt")
  const sizeBytes = record.sizeBytes
  if (
    !modelId || !tag || !id || !repoId || !file || !quant || !sha256 || !revision ||
    !displayName || !url || !registeredAt ||
    typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0
  ) {
    return null
  }
  if (!/^[a-f0-9]{64}$/.test(sha256)) return null
  if (!url.startsWith("https://huggingface.co/")) return null
  return {
    modelId,
    tag,
    id,
    repoId,
    file,
    quant,
    sha256,
    sizeBytes,
    revision,
    displayName,
    url,
    architecture: typeof record.architecture === "string" && record.architecture ? record.architecture : null,
    contextLength:
      typeof record.contextLength === "number" && Number.isSafeInteger(record.contextLength) && record.contextLength > 0
        ? record.contextLength
        : null,
    licenseId: typeof record.licenseId === "string" && record.licenseId ? record.licenseId : null,
    emitsReasoningChannel: record.emitsReasoningChannel === true,
    capabilities: normalizeCapabilities(
      Array.isArray(record.capabilities)
        ? (record.capabilities as readonly string[]).filter((value): value is string => typeof value === "string")
        : undefined,
    ),
    registeredAt,
  }
}

export function listCodevalancheDesktopLocalAiBrowseInstalls(
  env: NodeJS.ProcessEnv = getEnvironment(),
): readonly CodevalancheDesktopLocalAiBrowseInstallSpec[] {
  const filePath = resolveCodevalancheDesktopLocalAiBrowseInstallsPath(env)
  let mtimeMs: number
  try {
    mtimeMs = fs.statSync(filePath).mtimeMs
  } catch {
    browseInstallsGlobal.__codevalancheDesktopLocalAiBrowseInstallsCache = null
    return []
  }
  const cached = browseInstallsGlobal.__codevalancheDesktopLocalAiBrowseInstallsCache
  if (cached && cached.path === filePath && cached.mtimeMs === mtimeMs) return cached.installs
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<BrowseInstallsFile>
    if (parsed.format !== BROWSE_INSTALLS_FORMAT || !Array.isArray(parsed.installs)) return []
    const installs = parsed.installs
      .map(readSpec)
      .filter((spec): spec is CodevalancheDesktopLocalAiBrowseInstallSpec => spec !== null)
    browseInstallsGlobal.__codevalancheDesktopLocalAiBrowseInstallsCache = { path: filePath, mtimeMs, installs }
    return installs
  } catch {
    return []
  }
}

function writeInstalls(
  installs: readonly CodevalancheDesktopLocalAiBrowseInstallSpec[],
  env: NodeJS.ProcessEnv,
): void {
  const filePath = resolveCodevalancheDesktopLocalAiBrowseInstallsPath(env)
  const payload: BrowseInstallsFile = { format: BROWSE_INSTALLS_FORMAT, installs }
  writeFileAtomicDurableSync(filePath, `${JSON.stringify(payload, null, 2)}\n`)
  browseInstallsGlobal.__codevalancheDesktopLocalAiBrowseInstallsCache = null
}

function readBrowseInstallsForUpdate(env: NodeJS.ProcessEnv): readonly CodevalancheDesktopLocalAiBrowseInstallSpec[] {
  const filePath = resolveCodevalancheDesktopLocalAiBrowseInstallsPath(env)
  try { fs.statSync(filePath) } catch (error) { if (isMissingFsError(error)) return []; throw error }
  const reading = readFileForUpdateSync(filePath)
  if (reading.kind === "absent") return []
  let parsed: Partial<BrowseInstallsFile> | null
  const cleanText = reading.text.replace(/^\uFEFF/u, "")
  try { parsed = JSON.parse(cleanText) } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    quarantineUnreadableFileSync(filePath)
    return []
  }
  if (parsed?.format !== BROWSE_INSTALLS_FORMAT || !Array.isArray(parsed.installs)) {
    quarantineUnreadableFileSync(filePath)
    return []
  }
  const installs = parsed.installs.map(readSpec)
  if (cleanText !== reading.text || installs.some((spec) => spec === null)) quarantineUnreadableFileSync(filePath)
  return installs.filter((spec): spec is CodevalancheDesktopLocalAiBrowseInstallSpec => spec !== null)
}

export function registerCodevalancheDesktopLocalAiBrowseInstall(
  spec: CodevalancheDesktopLocalAiBrowseInstallSpec,
  env: NodeJS.ProcessEnv = getEnvironment(),
): void {
  const existing = readBrowseInstallsForUpdate(env)
  const next = [...existing.filter((entry) => entry.modelId !== spec.modelId), spec]
  writeInstalls(next, env)
}

export function removeCodevalancheDesktopLocalAiBrowseInstall(
  modelId: string,
  env: NodeJS.ProcessEnv = getEnvironment(),
): void {
  const existing = readBrowseInstallsForUpdate(env)
  const next = existing.filter((entry) => entry.modelId !== modelId)
  if (next.length !== existing.length) writeInstalls(next, env)
}

export function findCodevalancheDesktopLocalAiBrowseInstall(
  reference: string,
  env: NodeJS.ProcessEnv = getEnvironment(),
): CodevalancheDesktopLocalAiBrowseInstallSpec | null {
  return (
    listCodevalancheDesktopLocalAiBrowseInstalls(env).find(
      (entry) => entry.modelId === reference || entry.tag === reference || entry.id === reference,
    ) ?? null
  )
}

// --------------------------------------------------------------- projection

/**
 * A browse install projected into the catalog-model shape — the same idiom
 * `projectCodevalancheLocalInstallationAsCatalogModel` uses for registry
 * imports, because every downstream resolver (context size, GPU layers,
 * llama-server plan, architecture gate, download jobs) speaks that shape.
 * `downloadable: true` is the one deliberate difference from a registry
 * projection: these bytes came from a pull and may be pulled again (resume,
 * retry, update) through the same engine door that wrote them.
 */
export function projectCodevalancheBrowseInstallAsCatalogModel(
  spec: CodevalancheDesktopLocalAiBrowseInstallSpec,
): CodevalancheDesktopLocalAiCatalogModel {
  return {
    id: spec.id,
    providerId: "creator-local",
    tag: spec.tag,
    architecture: spec.architecture ?? undefined,
    modelId: spec.modelId,
    label: formatCodevalancheLocalModelDisplayName(spec.displayName),
    role: "fallback",
    roleLabel: "Discovered model",
    category: "recommended",
    hardwareLabel: "Fit checked at download",
    contextLabel: spec.contextLength
      ? `${Math.round(spec.contextLength / 1024)}K context`
      : "Context read at load",
    approximateSizeLabel: formatBrowseApproximateSize(spec.sizeBytes),
    downloadable: true,
    cloudOnly: false,
    ...(spec.emitsReasoningChannel ? { emitsReasoningChannel: true } : {}),
    agent: {
      toolLoopReliable: true,
      supportsCodeEdit: true,
      ...(spec.contextLength ? { contextWindowTokens: spec.contextLength }
        : { contextWindowUnknownReason: "metadata_absent" as const }),
      qualityTier: 2,
      speedTier: 3,
    },
    gguf: {
      repo: spec.repoId,
      file: spec.file,
      quant: spec.quant,
      sizeBytes: spec.sizeBytes,
      sha256: spec.sha256,
      license: {
        id: spec.licenseId ?? "unspecified",
        sourceRepo: spec.repoId,
      },
      sourceRevision: {
        commit: spec.revision,
        ref: "main",
        capturedAt: spec.registeredAt,
      },
      quantProvenance: {
        producer: splitCodevalancheBrowseRepoId(spec.repoId).publisher,
        baseModel: spec.repoId,
        relationship: "third-party",
      },
    },
  }
}

function formatBrowseApproximateSize(sizeBytes: number): string {
  const gigabytes = sizeBytes / 1024 ** 3
  if (gigabytes >= 1) return `About ${gigabytes.toFixed(1)}GB`
  return `About ${Math.max(1, Math.round(sizeBytes / 1024 ** 2))}MB`
}

/**
 * The engine `/api/pull` artifact body for a spec — field-for-field what
 * `parse_pull_artifact` validates on the Rust side.
 */
export function buildCodevalancheBrowseInstallPullArtifact(
  spec: CodevalancheDesktopLocalAiBrowseInstallSpec,
): Record<string, unknown> {
  return {
    id: spec.id,
    url: spec.url,
    file: spec.file,
    quant: spec.quant,
    sha256: spec.sha256,
    sizeBytes: spec.sizeBytes,
    label: spec.displayName,
    repo: spec.repoId,
    architectureRunnable:
      spec.architecture === null || CODEVALANCHE_ENGINE_SUPPORTED_ARCHITECTURES.has(spec.architecture),
    revision: spec.revision,
    ...(spec.licenseId ? { license: spec.licenseId } : {}),
    emitsReasoningChannel: spec.emitsReasoningChannel,
  }
}
