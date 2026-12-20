/**
 * ModelPackageV2 — the installation record that makes a local model DATA.
 *
 * WO-LOCAL-RUNTIME-BUS F1. Until this record existed, every surface that had
 * to answer "what is installed / where are its bytes / how do I load it"
 * resolved through the COMPILED catalog, so a model whose id was not in the
 * shipped binary could not exist: TS listing walked the catalog, delete
 * resolved through the catalog, the loader threw "Unknown Codevalanche local
 * model." — the 58-file Qwen3.8 release wave and the 24GB orphan incident are
 * both this one coupling, measured twice in one day.
 *
 * THE DIVISION OF AUTHORITY (owner direction "aplica rust masiv", 2026-08-14):
 *
 *   - Rust (codevalanche-engine-control, registry.rs) is the WRITER. It creates,
 *     adopts and removes installation records and owns every byte move.
 *   - TypeScript READS. This module defines the wire/disk shape and a reader;
 *     nothing in lib/ may write an installation record. Mutations go through
 *     the engine-control HTTP surface like every other store mutation.
 *
 * The record deliberately contains NO commands, NO executable paths and NO
 * scripts: a model package is untrusted data about bytes, never behavior.
 *
 * ON DISK:
 *   <modelStoreRoot>/installations/<installationId>.json   — one record each
 *   <modelStoreRoot>/blobs/sha256/<digest>/<fileName>      — imported bytes
 *
 * Adopted legacy installs keep their bytes where they are
 * (<modelStoreRoot>/<catalog-id>/<file>) and record `artifact.kind:
 * "legacy-dir"` — adoption must never move or re-download gigabytes.
 */

export const CODEVALANCHE_MODEL_INSTALLATION_FORMAT = "codevalanche-model-installation/v1"

/**
 * The pre-rename spelling of the SAME v1 record — AUDIT-SCHEMA-DRIFT U5.
 *
 * The Creator -> Codevalanche rename changed this discriminator and the store
 * root together. A receipt written by the previous generation parses as `null`
 * here, and the caller correctly reads `null` as "not installed" — so a model
 * whose gigabytes are sitting on disk simply disappears from the library, and
 * because the root moved too, every legacy model disappears at once (37.04 GB on
 * the audited machine).
 *
 * Accepting it is READ-ONLY compatibility. Nothing in `lib/` writes a receipt —
 * Rust's `registry.rs` is the sole writer — and a legacy record is normalized to
 * the current literal on the way out, so no consumer has to learn which
 * generation wrote it. Every other field stays exactly as strict: this widens
 * one discriminator, nothing else.
 */
export const CODEVALANCHE_MODEL_INSTALLATION_LEGACY_FORMAT = "creator-model-installation/v1"

const ACCEPTED_INSTALLATION_FORMATS: readonly string[] = [
  CODEVALANCHE_MODEL_INSTALLATION_FORMAT,
  CODEVALANCHE_MODEL_INSTALLATION_LEGACY_FORMAT,
]

export type CodevalancheModelInstallationArtifact =
  | {
      /** Bytes live in the content-addressed blob store. */
      readonly kind: "blob"
      readonly digest: string
      readonly fileName: string
    }
  | {
      /** Bytes live in a pre-registry per-catalog-id directory, untouched. */
      readonly kind: "legacy-dir"
      readonly directoryName: string
      readonly fileName: string
    }

export type CodevalancheModelInstallationProvenance = {
  readonly source: "catalog-seed" | "user-import-file" | "user-import-url"
  readonly repo?: string
  readonly commit?: string
  readonly url?: string
  readonly importedAt: string
}

export type CodevalancheModelInstallationRecord = {
  readonly format: typeof CODEVALANCHE_MODEL_INSTALLATION_FORMAT
  readonly installationId: string
  /** Routable tag, unique across the store (e.g. "import-1a2b3c4d" or an adopted legacy tag). */
  readonly tag: string
  /** Fully qualified id the router speaks: `creator-local:<tag>`. */
  readonly modelId: string
  readonly label: string
  /** "gguf" today; the field exists so a second format is data, not a refactor. */
  readonly artifactFormat: "gguf"
  readonly artifact: CodevalancheModelInstallationArtifact
  readonly sizeBytes: number
  readonly sha256: string
  /** GGML architecture read from the GGUF header at import; null when unreadable. */
  readonly architecture: string | null
  /** Transformer block count + 1 output layer, when the header yielded it. */
  readonly gpuLayerCount: number | null
  /** Context length the artifact claims, when the header yielded it. */
  readonly contextWindowTokens: number | null
  readonly operations: readonly ("chat")[]
  readonly modalities: readonly ("text")[]
  /**
   * The F3 manifest flag that replaces the name-regex reasoning strip: models
   * that think out loud declare it as DATA. Adopted deepseek-r1 records carry
   * true; unknown imports default false (a wrong false shows reasoning text,
   * a wrong true eats user bytes — the visible failure is the safer one).
   */
  readonly emitsReasoningChannel: boolean
  readonly provenance: CodevalancheModelInstallationProvenance
}

/** Directory names under the model store root that the registry owns. */
export const CODEVALANCHE_MODEL_REGISTRY_INSTALLATIONS_DIR = "installations"
export const CODEVALANCHE_MODEL_REGISTRY_BLOBS_DIR = "blobs"
/** The digest algorithm directory under blobs/: blobs/sha256/<digest>/<file>. */
export const CODEVALANCHE_MODEL_REGISTRY_BLOBS_ALGO_DIR = "sha256"
/** The transfer lane's staging tree under the store root; adoption never scans it. */
export const CODEVALANCHE_MODEL_REGISTRY_STAGING_DIR = ".staging"

const INSTALLATION_TAG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}(:[a-z0-9][a-z0-9._-]{0,63})?$/i

/**
 * Strict reader. Returns null rather than a partial record: a record that
 * cannot vouch for its digest, size and artifact location cannot authorize a
 * load, and the caller must treat that as "not installed", not as a crash.
 * Unknown extra keys are tolerated (forward compatibility for later phases);
 * missing or malformed REQUIRED keys are not.
 */
export function readCodevalancheModelInstallationRecord(value: unknown): CodevalancheModelInstallationRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  // U5 — both spellings of the v1 record are read; see the legacy constant.
  if (typeof record.format !== "string" || !ACCEPTED_INSTALLATION_FORMATS.includes(record.format)) return null
  const installationId = readNonEmptyString(record.installationId)
  const tag = readNonEmptyString(record.tag)
  const modelId = readNonEmptyString(record.modelId)
  const label = readNonEmptyString(record.label)
  const sha256 = readNonEmptyString(record.sha256)
  const importedAt = readNonEmptyString((record.provenance as Record<string, unknown> | undefined)?.importedAt)
  if (!installationId || !tag || !modelId || !label || !sha256 || !importedAt) return null
  if (!INSTALLATION_TAG_PATTERN.test(tag)) return null
  if (modelId !== `creator-local:${tag}`) return null
  if (!/^[a-f0-9]{64}$/.test(sha256)) return null
  if (record.artifactFormat !== "gguf") return null
  if (!Number.isSafeInteger(record.sizeBytes) || (record.sizeBytes as number) <= 0) return null

  const artifactRaw = record.artifact as Record<string, unknown> | undefined
  let artifact: CodevalancheModelInstallationArtifact | null = null
  if (artifactRaw && artifactRaw.kind === "blob") {
    const digest = readNonEmptyString(artifactRaw.digest)
    const fileName = readSafeFileName(artifactRaw.fileName)
    if (digest && /^[a-f0-9]{64}$/.test(digest) && fileName) artifact = { kind: "blob", digest, fileName }
  } else if (artifactRaw && artifactRaw.kind === "legacy-dir") {
    const directoryName = readSafeFileName(artifactRaw.directoryName)
    const fileName = readSafeFileName(artifactRaw.fileName)
    if (directoryName && fileName) artifact = { kind: "legacy-dir", directoryName, fileName }
  }
  if (!artifact) return null

  const provenanceRaw = record.provenance as Record<string, unknown>
  const source = provenanceRaw.source
  if (source !== "catalog-seed" && source !== "user-import-file" && source !== "user-import-url") return null

  return {
    format: CODEVALANCHE_MODEL_INSTALLATION_FORMAT,
    installationId,
    tag,
    modelId,
    label,
    artifactFormat: "gguf",
    artifact,
    sizeBytes: record.sizeBytes as number,
    sha256,
    architecture: readNullableString(record.architecture),
    gpuLayerCount: readNullablePositiveInteger(record.gpuLayerCount),
    contextWindowTokens: readNullablePositiveInteger(record.contextWindowTokens),
    operations: ["chat"],
    modalities: ["text"],
    emitsReasoningChannel: record.emitsReasoningChannel === true,
    provenance: {
      source,
      repo: readNonEmptyString(provenanceRaw.repo) ?? undefined,
      commit: readNonEmptyString(provenanceRaw.commit) ?? undefined,
      url: readNonEmptyString(provenanceRaw.url) ?? undefined,
      importedAt,
    },
  }
}

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null
}

function readNullableString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null
}

function readNullablePositiveInteger(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : null
}

/**
 * A path SEGMENT, not a path: separators, drive letters, dots-only names and
 * anything that could traverse are refused here, once, instead of at every
 * consumer. Registry records come from disk, and disk is writable by more
 * software than Codevalanche.
 */
function readSafeFileName(value: unknown): string | null {
  const text = readNonEmptyString(value)
  if (!text) return null
  if (text === "." || text === "..") return null
  if (/[\\/:*?"<>|]/.test(text)) return null
  if (text.startsWith(".")) return null
  return text
}
