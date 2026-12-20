import { parseCodevalancheProjectsInputMarker, type CodevalancheProjectsInputMarker } from "./codevalancheProjectsInputMarker.ts"
import { CodevalancheProjectsError } from "./codevalancheProjectsErrors.ts"

type CodevalancheProjectsInputCandidate = Readonly<{
  runId: string
  marker: Readonly<CodevalancheProjectsInputMarker>
  input: Readonly<Record<string, unknown>>
}>
type Verifier = (candidate: CodevalancheProjectsInputCandidate) => boolean
type RequirementResolver = (candidate: { runId: string; input: unknown }) => {
  nativeAttemptRequired: boolean
  retainedNativeAttemptRequired?: boolean
  /** Legacy field name: requires a host for any unowned Projects thread input; never proves a human or grants a role. */
  unownedCoordinatorInput?: boolean
} | null
type Proof = { marker: string; verify: Verifier; nativeAttemptRequired: boolean; mayExecute?: () => boolean }
const CELL = Symbol.for("codevalanche.projects.inputOrigin.v1")
type Registry = { proofs: Map<string, Proof>; verifier?: Verifier; requirements?: RequirementResolver }
function registry(): Registry {
  const cells = globalThis as typeof globalThis & { [CELL]?: Registry }
  return cells[CELL] ??= { proofs: new Map() }
}

/** Server composition installs journal/admission readback, including for replay after a restart. */
export function registerCodevalancheProjectsInputVerifier(verify: Verifier, requirements?: RequirementResolver): () => void {
  const cell = registry()
  cell.verifier = verify
  cell.requirements = requirements
  return () => { if (cell.verifier === verify) { delete cell.verifier; delete cell.requirements } }
}

/** The marker is cloned; only the live server callback can attest its committed run binding. */
export function registerCodevalancheProjectsInputProof(input: {
  runId: string; marker: CodevalancheProjectsInputMarker; verify: Verifier; nativeAttemptRequired?: boolean; mayExecute?: () => boolean
}): () => void {
  const marker = parseCodevalancheProjectsInputMarker(input.marker)
  if (!input.runId.trim() || !marker) throw new CodevalancheProjectsError("projects_input_proof_invalid")
  const cell = registry()
  const proof: Proof = { marker: JSON.stringify(marker), verify: input.verify, nativeAttemptRequired: input.nativeAttemptRequired === true,
    ...(input.mayExecute ? { mayExecute: input.mayExecute } : {}) }
  cell.proofs.set(input.runId, proof)
  return () => { if (cell.proofs.get(input.runId) === proof) cell.proofs.delete(input.runId) }
}

/** Refusal requirements, never grants. A known owned run cannot fall back after losing its marker or host. */
export function getVerifiedCodevalancheProjectsInputRequirements(candidate: { runId: string; input: unknown }): {
  requireHost: true; requireNativeAttempt: boolean; requireRetainedNativeAttempt?: true
} | null {
  const cell = registry(), proof = cell.proofs.get(candidate.runId)
  if (proof?.mayExecute && !proof.mayExecute()) throw new CodevalancheProjectsError("projects_input_binding_unavailable")
  const expected: ReturnType<RequirementResolver> | undefined = proof ? { nativeAttemptRequired: proof.nativeAttemptRequired } : cell.requirements?.(candidate)
  const verified = isVerifiedCodevalancheProjectsInput(candidate)
  if (expected && !verified && !expected.unownedCoordinatorInput) throw new CodevalancheProjectsError("projects_input_binding_unavailable")
  return verified || expected?.unownedCoordinatorInput ? { requireHost: true, requireNativeAttempt: expected?.nativeAttemptRequired === true,
    ...(expected?.retainedNativeAttemptRequired === true ? { requireRetainedNativeAttempt: true as const } : {}) } : null
}

/** Fail closed: serialized data can identify a candidate, never attest its own origin. */
export function isVerifiedCodevalancheProjectsInput(candidate: { runId: string; input: unknown }): boolean {
  if (!candidate.input || typeof candidate.input !== "object" || Array.isArray(candidate.input)) return false
  const input = candidate.input as Record<string, unknown>
  const marker = parseCodevalancheProjectsInputMarker(input.projectsInput)
  if (!marker) return false
  const cell = registry()
  const proof = cell.proofs.get(candidate.runId)
  if (proof && proof.marker !== JSON.stringify(marker)) return false
  try { return (proof?.verify ?? cell.verifier)?.({ runId: candidate.runId, marker, input }) === true } catch { return false }
}
