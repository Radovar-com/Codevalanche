import { ApplicationError } from "../../errors/applicationError.ts"

const CODEVALANCHE_HUGGING_FACE_ARTIFACT_SEGMENT = "resolve/main"
const CODEVALANCHE_HUGGING_FACE_POINTER_SEGMENT = "raw/main"

export function buildHuggingFaceResolveUrl(repo: string, file: string): string {
  return `https://huggingface.co/${repo}/${CODEVALANCHE_HUGGING_FACE_ARTIFACT_SEGMENT}/${encodeURIComponent(file)}`
}

type CodevalancheImmutableArtifactRevisionErrorCode = "immutable_revision_required"

export class CodevalancheImmutableArtifactRevisionError extends ApplicationError {
  declare readonly code: CodevalancheImmutableArtifactRevisionErrorCode

  constructor() {
    super({ code: "immutable_revision_required", area: "local-models", messageKey: "errors.localModels.invalid", retryable: false,
      diagnosticMessage: "An exact 40-character lowercase Git commit is required for an artifact download." })
    this.name = "CodevalancheImmutableArtifactRevisionError"
  }
}

export function isCodevalancheImmutableArtifactRevision(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{40}$/.test(value)
}

/**
 * The artifact URL pinned to the immutable revision the catalog recorded.
 *
 * `main` is a mutable ref: between the moment the catalog captured its digest
 * and the moment a user presses Install, a repo owner can move it. The digest
 * still protects the BYTES — a moved ref yields `digest_mismatch`, not a wrong
 * install — but the failure then reads as "corrupt download" when the truth is
 * "the source changed", and the transfer is not reproducible. The catalog has
 * recorded `sourceRevision.commit` since 2026-08-05 precisely for this;
 * WO-LOCAL-RUNTIME-BUS F2 is where it finally reaches the transfer.
 *
 * This builder is itself an enforcement point because it is also used by
 * generated native projections. No caller can accidentally turn an absent or
 * malformed revision into a mutable `main` download.
 */
export function buildHuggingFaceResolveUrlAtRevision(
  repo: string,
  file: string,
  commit: string | undefined,
): string {
  if (!isCodevalancheImmutableArtifactRevision(commit)) {
    throw new CodevalancheImmutableArtifactRevisionError()
  }
  return `https://huggingface.co/${repo}/resolve/${commit}/${encodeURIComponent(file)}`
}

/**
 * URL of the Git-LFS POINTER for the same artifact `buildHuggingFaceResolveUrl`
 * downloads — a few hundred bytes of text naming the artifact's oid and size,
 * never the artifact itself.
 *
 * It lives beside the resolve builder, and encodes `file` the same way, on
 * purpose: a register captured from a differently-encoded URL would vouch for
 * an artifact the user never fetches. Every current catalog file name happens
 * to be encode-invariant, so the two spellings address the same object today
 * and the divergence would have stayed latent until the first file name
 * containing a character encodeURIComponent rewrites.
 */
export function buildHuggingFaceLfsPointerUrl(repo: string, file: string): string {
  return `https://huggingface.co/${repo}/${CODEVALANCHE_HUGGING_FACE_POINTER_SEGMENT}/${encodeURIComponent(file)}`
}

/**
 * URL of the Git-LFS pointer at the same immutable revision as a catalog
 * artifact. The capture register must pin the pointer and the eventual
 * download to one source revision; reading `raw/main` makes a historical
 * catalog fail when a publisher removes or repoints a file on its default
 * branch.
 */
export function buildHuggingFaceLfsPointerUrlAtRevision(
  repo: string,
  file: string,
  commit: string | undefined,
): string {
  if (!isCodevalancheImmutableArtifactRevision(commit)) {
    throw new CodevalancheImmutableArtifactRevisionError()
  }
  return `https://huggingface.co/${repo}/raw/${commit}/${encodeURIComponent(file)}`
}
