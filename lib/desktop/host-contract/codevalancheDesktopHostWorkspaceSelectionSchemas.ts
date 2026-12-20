import { readExactSerializableRecordOrNull as readExactSerializableRecord } from "../../core/readExactSerializableRecord.ts"

type CodevalancheDesktopHostWorkspaceSelectionCanceledResult = {
  readonly ok: true
  readonly canceled: true
  readonly path: null
}

type CodevalancheDesktopHostWorkspaceSelectionUnauthorizedResult = {
  readonly ok: false
  readonly canceled: false
  readonly path: null
  readonly error: "unauthorized_sender"
}

type CodevalancheDesktopHostGithubImportProofUnavailableResult = {
  readonly ok: false
  readonly canceled: false
  readonly path: null
  readonly error: "github_import_picker_proof_unavailable"
}

function isCodevalancheDesktopHostWorkspaceSelectionCanceledResult(
  value: unknown,
): value is CodevalancheDesktopHostWorkspaceSelectionCanceledResult {
  const result = readExactSerializableRecord(value, ["ok", "canceled", "path"])
  return result?.ok === true && result.canceled === true && result.path === null
}

function isCodevalancheDesktopHostWorkspaceSelectionUnauthorizedResult(
  value: unknown,
): value is CodevalancheDesktopHostWorkspaceSelectionUnauthorizedResult {
  const result = readExactSerializableRecord(value, ["ok", "canceled", "path", "error"])
  return result?.ok === false
    && result.canceled === false
    && result.path === null
    && result.error === "unauthorized_sender"
}

function isCodevalancheDesktopHostGithubImportProofUnavailableResult(
  value: unknown,
): value is CodevalancheDesktopHostGithubImportProofUnavailableResult {
  const result = readExactSerializableRecord(value, ["ok", "canceled", "path", "error"])
  return result?.ok === false
    && result.canceled === false
    && result.path === null
    && result.error === "github_import_picker_proof_unavailable"
}

// ---------------------------------------------------------------------------
// Cutover completion — the selected-path half of this surface.
//
// The readiness table above is left byte-identical: it is a truthful statement
// about the ELECTRON producer, which resolves an unbounded string with
// `path.resolve` and hands it back. What follows is the concrete cutover
// contract the Tauri adapter enforces at the boundary, which is what turns
// those blockers into refusals instead of coercions.
// ---------------------------------------------------------------------------

/** `path.resolve` output; the Windows MAX_PATH-with-long-paths ceiling. */
const MAX_SELECTED_PATH_LENGTH = 32_767
const WINDOWS_ABSOLUTE_PATH_PATTERN = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/u
/**
 * `createCodevalancheDesktopGithubImportPickerProof`: base64url payload, a dot,
 * then the base64url SHA-256 HMAC (32 bytes -> 43 base64url characters).
 */
const GITHUB_IMPORT_PICKER_PROOF_PATTERN = /^[A-Za-z0-9_-]{1,4096}\.[A-Za-z0-9_-]{43}$/u

type CodevalancheDesktopHostWorkspaceSelectionSelectedResult = {
  readonly ok: true
  readonly canceled: false
  readonly path: string
}

type CodevalancheDesktopHostGithubImportSelectedResult = {
  readonly ok: true
  readonly canceled: false
  readonly path: string
  readonly pickerProof: string
}

function isCanonicalAbsolutePath(value: unknown): value is string {
  if (typeof value !== "string") return false
  if (value.length === 0 || value.length > MAX_SELECTED_PATH_LENGTH) return false
  if (value.includes("\0") || value.trim() !== value) return false
  if (!(value.startsWith("/") || WINDOWS_ABSOLUTE_PATH_PATTERN.test(value))) return false
  // `path.resolve` never leaves a traversal segment behind. One that survives
  // is a path this surface did not produce.
  return !value.split(/[\\/]+/u).some((segment) => segment === "." || segment === "..")
}

function isCodevalancheDesktopHostWorkspaceSelectionSelectedResult(
  value: unknown,
): value is CodevalancheDesktopHostWorkspaceSelectionSelectedResult {
  const result = readExactSerializableRecord(value, ["ok", "canceled", "path"])
  return result?.ok === true && result.canceled === false && isCanonicalAbsolutePath(result.path)
}

function isCodevalancheDesktopHostGithubImportSelectedResult(
  value: unknown,
): value is CodevalancheDesktopHostGithubImportSelectedResult {
  const result = readExactSerializableRecord(value, ["ok", "canceled", "path", "pickerProof"])
  return result?.ok === true
    && result.canceled === false
    && isCanonicalAbsolutePath(result.path)
    && typeof result.pickerProof === "string"
    && GITHUB_IMPORT_PICKER_PROOF_PATTERN.test(result.pickerProof)
}

/** `createWorkspaceFolder` and `pickWorkspaceFolder` share one answer union. */
export function isCodevalancheDesktopHostWorkspaceSelectionResult(value: unknown): boolean {
  return isCodevalancheDesktopHostWorkspaceSelectionSelectedResult(value)
    || isCodevalancheDesktopHostWorkspaceSelectionCanceledResult(value)
    || isCodevalancheDesktopHostWorkspaceSelectionUnauthorizedResult(value)
}

export function isCodevalancheDesktopHostGithubImportSelectionResult(value: unknown): boolean {
  return isCodevalancheDesktopHostGithubImportSelectedResult(value)
    || isCodevalancheDesktopHostWorkspaceSelectionCanceledResult(value)
    || isCodevalancheDesktopHostWorkspaceSelectionUnauthorizedResult(value)
    || isCodevalancheDesktopHostGithubImportProofUnavailableResult(value)
}

export const CODEVALANCHE_DESKTOP_HOST_WORKSPACE_SELECTION_CUTOVER_SCHEMA_IDS = Object.freeze({
  createWorkspaceFolder: Object.freeze([
    "CodevalancheDesktopHostWorkspaceSelectionRequest",
    "CodevalancheDesktopHostWorkspaceSelectionResult",
  ]),
  pickGithubImportFolder: Object.freeze([
    "CodevalancheDesktopHostWorkspaceSelectionRequest",
    "CodevalancheDesktopHostGithubImportSelectionResult",
  ]),
  pickWorkspaceFolder: Object.freeze([
    "CodevalancheDesktopHostWorkspaceSelectionRequest",
    "CodevalancheDesktopHostWorkspaceSelectionResult",
  ]),
})
