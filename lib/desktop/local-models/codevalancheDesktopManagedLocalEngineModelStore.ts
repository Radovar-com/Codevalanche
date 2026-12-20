import { lstat, readFile } from "node:fs/promises"
import path from "node:path"
import { ApplicationError } from "../../errors/applicationError.ts"

import {
  CODEVALANCHE_DESKTOP_LOCAL_AI_CATALOG,
  findCodevalancheDesktopLocalAiCatalogModel,
  type CodevalancheDesktopLocalAiCatalogModel,
} from "../codevalancheDesktopLocalAiCatalog.ts"
import {
  listCodevalancheDesktopLocalAiBrowseInstalls,
  projectCodevalancheBrowseInstallAsCatalogModel,
} from "./codevalancheDesktopLocalAiBrowseInstalls.ts"
import { listCodevalancheLocalAiInstalledRecords } from "./codevalancheDesktopLocalAiRegistryReader.ts"
import { resolveCodevalancheManagedLocalEnginePaths } from "./codevalancheDesktopManagedLocalEngineConfig.ts"
import { acquireProcessGenerationLock } from "../../runtime/processGenerationLock.ts"
import type { CodevalancheManagedEngineModelMetadata } from "../codevalancheDesktopManagedLocalEngineTypes.ts"

export type CodevalancheManagedLocalEngineMetadataCorruptionCode =
  | "metadata_catalog_mismatch"
  | "metadata_json_invalid"
  | "metadata_shape_invalid"

export class CodevalancheManagedLocalEngineMetadataCorruptionError extends ApplicationError {
  declare readonly code: CodevalancheManagedLocalEngineMetadataCorruptionCode

  constructor(code: CodevalancheManagedLocalEngineMetadataCorruptionCode) {
    super({ code, area: "local-models", messageKey: "errors.localModels.corrupt", retryable: false,
      diagnosticMessage: `codevalanche_managed_model_metadata_corrupt:${code}` })
    this.name = "CodevalancheManagedLocalEngineMetadataCorruptionError"
  }
}

type CodevalancheManagedLocalEngineLifecycleErrorCode = "codevalanche_managed_model_lifecycle_busy"

class CodevalancheManagedLocalEngineLifecycleError extends ApplicationError {
  declare readonly code: CodevalancheManagedLocalEngineLifecycleErrorCode
  constructor(code: CodevalancheManagedLocalEngineLifecycleErrorCode, message: string = code) {
    super({ code, area: "local-models", messageKey: "errors.localModels.busy", retryable: true, diagnosticMessage: message })
    this.name = "CodevalancheManagedLocalEngineLifecycleError"
  }
}
const CODEVALANCHE_MANAGED_MODEL_LIFECYCLE_BUSY = "codevalanche_managed_model_lifecycle_busy"

export async function listCodevalancheManagedLocalEngineModels(): Promise<CodevalancheManagedEngineModelMetadata[]> {
  const models: CodevalancheManagedEngineModelMetadata[] = []
  for (const model of CODEVALANCHE_DESKTOP_LOCAL_AI_CATALOG) {
    if (!model.gguf) continue
    try {
      const parsed = await readCodevalancheManagedLocalEngineModelMetadata(model)
      if (parsed) models.push(parsed)
    } catch (error) {
      if (error instanceof CodevalancheManagedLocalEngineMetadataCorruptionError) continue
      throw error
    }
  }
  // F1: registry installations (imports, adoptions) list beside catalog
  // installs. The reader already refused records whose bytes are absent or
  // the wrong size, so everything appended here is installed in the same
  // sense the receipts above are. A tag both sides know keeps the catalog
  // receipt: an adopted legacy record describes the SAME bytes.
  const catalogTags = new Set(models.map((entry) => entry.tag))
  for (const { record } of listCodevalancheLocalAiInstalledRecords()) {
    if (catalogTags.has(record.tag)) continue
    models.push({
      tag: record.tag,
      modelId: record.modelId,
      label: record.label,
      repo: record.provenance.repo ?? "user-import",
      file: record.artifact.fileName,
      quant: "imported",
      sizeBytes: record.sizeBytes,
      downloadedAt: record.provenance.importedAt,
      sha256: record.sha256,
    })
  }
  // Discovery installs (LM Studio parity, 20260829) list through the SAME
  // receipt reader catalog installs use: the register only names candidates,
  // the on-disk receipt + artifact pair decides. A spec whose bytes never
  // finished downloading therefore stays out, exactly like a catalog model
  // mid-pull.
  const knownTags = new Set(models.map((entry) => entry.tag))
  for (const spec of listCodevalancheDesktopLocalAiBrowseInstalls()) {
    if (knownTags.has(spec.tag)) continue
    try {
      const parsed = await readCodevalancheManagedLocalEngineModelMetadata(
        projectCodevalancheBrowseInstallAsCatalogModel(spec),
      )
      if (parsed) models.push(parsed)
    } catch (error) {
      if (error instanceof CodevalancheManagedLocalEngineMetadataCorruptionError) continue
      throw error
    }
  }
  return models.sort((left, right) => left.label.localeCompare(right.label))
}

export function resolveCodevalancheManagedLocalEngineModelDirectory(model: CodevalancheDesktopLocalAiCatalogModel): string {
  return path.join(resolveCodevalancheManagedLocalEnginePaths().modelStoreRoot, model.id)
}

export type CodevalancheManagedLocalEngineArtifactClaimState = "free" | "held_by_this_process" | "held_elsewhere"

/**
 * Non-destructive check of who holds a model's artifact claim.
 *
 * The generation-fenced lock is the judge: it hands the claim over only when
 * the recorded owner is provably gone, and refuses when the owner is alive or
 * its identity cannot be read. So "we could take it" means the previous holder
 * was dead, and anything else is reported as still held — fail closed.
 */
export function inspectCodevalancheManagedLocalEngineArtifactClaim(
  modelTag: string,
): CodevalancheManagedLocalEngineArtifactClaimState {
  const model = findCodevalancheDesktopLocalAiCatalogModel(modelTag)
  if (!model) throw new Error("Unknown Codevalanche local model.")
  let release: (() => void) | null = null
  try {
    release = acquireCodevalancheManagedLocalEngineModelLock(model)
  } catch (error) {
    if (error instanceof CodevalancheManagedLocalEngineLifecycleError &&
      error.code === CODEVALANCHE_MANAGED_MODEL_LIFECYCLE_BUSY) {
      return "held_elsewhere"
    }
    throw error
  }
  release()
  return "free"
}

function acquireCodevalancheManagedLocalEngineModelLock(model: CodevalancheDesktopLocalAiCatalogModel): () => void {
  const lockPath = path.join(resolveCodevalancheManagedLocalEnginePaths().modelStoreRoot, ".locks", `${model.id}.lock`)
  try {
    return acquireProcessGenerationLock({ lockPath, busyCode: CODEVALANCHE_MANAGED_MODEL_LIFECYCLE_BUSY })
  } catch (error) {
    if (error instanceof Error && error.message === CODEVALANCHE_MANAGED_MODEL_LIFECYCLE_BUSY) {
      throw new CodevalancheManagedLocalEngineLifecycleError(CODEVALANCHE_MANAGED_MODEL_LIFECYCLE_BUSY)
    }
    throw error
  }
}

async function lstatCodevalancheManagedLocalEnginePath(filePath: string) {
  return lstat(filePath).catch((error) => {
    if (isNodeErrorCode(error, "ENOENT")) return null
    throw error
  })
}

export async function readCodevalancheManagedLocalEngineModelMetadata(
  model: CodevalancheDesktopLocalAiCatalogModel,
  metadataPath = path.join(/*turbopackIgnore: true*/ resolveCodevalancheManagedLocalEngineModelDirectory(model), "model.json"),
): Promise<CodevalancheManagedEngineModelMetadata | null> {
  const gguf = model.gguf
  if (!gguf || !isSafeCodevalancheManagedModelPathSegment(model.id) || !isSafeCodevalancheManagedModelPathSegment(gguf.file)) {
    throw new CodevalancheManagedLocalEngineMetadataCorruptionError("metadata_catalog_mismatch")
  }
  let raw: string
  try {
    raw = await readFile(/*turbopackIgnore: true*/ metadataPath, "utf8")
  } catch (error) {
    if (isNodeErrorCode(error, "ENOENT")) return null
    throw error
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new CodevalancheManagedLocalEngineMetadataCorruptionError("metadata_json_invalid")
  }
  if (!isCodevalancheManagedLocalEngineMetadataShape(parsed)) {
    throw new CodevalancheManagedLocalEngineMetadataCorruptionError("metadata_shape_invalid")
  }
  if (
    parsed.tag !== model.tag ||
    parsed.modelId !== model.modelId ||
    parsed.repo !== gguf.repo ||
    parsed.file !== gguf.file ||
    parsed.quant !== gguf.quant
  ) {
    throw new CodevalancheManagedLocalEngineMetadataCorruptionError("metadata_catalog_mismatch")
  }
  if (parsed.sizeBytes !== gguf.sizeBytes) {
    // A superseded install is not corruption: the catalog may move to a newer
    // upstream revision while this directory still holds the OLDER revision
    // named by its own Rust-store receipt (the Gemma corrections did exactly
    // this).
    // The receipt is trusted only when the artifact vouches for it: same
    // identity fields above, and an artifact whose length is the recorded one.
    // Anything else keeps the corruption refusal.
    const artifact = await lstatCodevalancheManagedLocalEnginePath(
      path.join(path.dirname(metadataPath), gguf.file),
    )
    if (!artifact?.isFile() || artifact.isSymbolicLink() || artifact.size !== parsed.sizeBytes) {
      throw new CodevalancheManagedLocalEngineMetadataCorruptionError("metadata_catalog_mismatch")
    }
  }
  return {
    tag: model.tag,
    modelId: model.modelId,
    label: model.label,
    repo: gguf.repo,
    file: gguf.file,
    quant: gguf.quant,
    sizeBytes: parsed.sizeBytes,
    downloadedAt: parsed.downloadedAt,
    sha256: parsed.sha256,
  }
}

function isCodevalancheManagedLocalEngineMetadataShape(
  value: unknown,
): value is CodevalancheManagedEngineModelMetadata {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const parsed = value as Partial<CodevalancheManagedEngineModelMetadata>
  return typeof parsed.tag === "string" && parsed.tag.length > 0 &&
    typeof parsed.modelId === "string" && parsed.modelId.length > 0 &&
    typeof parsed.label === "string" && parsed.label.length > 0 &&
    typeof parsed.repo === "string" && parsed.repo.length > 0 &&
    typeof parsed.file === "string" && parsed.file.length > 0 &&
    typeof parsed.quant === "string" && parsed.quant.length > 0 &&
    typeof parsed.sizeBytes === "number" && Number.isSafeInteger(parsed.sizeBytes) && parsed.sizeBytes > 0 &&
    typeof parsed.downloadedAt === "string" && Number.isFinite(Date.parse(parsed.downloadedAt)) &&
    typeof parsed.sha256 === "string" && (parsed.sha256 === "" || /^[a-f0-9]{64}$/.test(parsed.sha256))
}

function isSafeCodevalancheManagedModelPathSegment(value: string): boolean {
  return value.length > 0 && value !== "." && value !== ".." &&
    !path.isAbsolute(value) && path.basename(value) === value
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === code
}

export function getCodevalancheManagedLocalEngineCatalogDownloadableModels(): readonly CodevalancheDesktopLocalAiCatalogModel[] {
  return CODEVALANCHE_DESKTOP_LOCAL_AI_CATALOG.filter((model) => Boolean(model.gguf))
}
