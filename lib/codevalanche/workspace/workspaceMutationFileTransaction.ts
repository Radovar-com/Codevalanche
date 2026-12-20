import { createHash } from "node:crypto"

const WORKSPACE_MUTATION_SHA256_RE = /^[a-f0-9]{64}$/

export class WorkspaceMutationStalePreimageError extends Error {
  readonly code = "workspace_mutation_stale_preimage"
  readonly relativePath: string
  readonly expected: string
  readonly actual: string

  constructor(
    relativePath: string,
    expected: string,
    actual: string,
  ) {
    super(`workspace_mutation_stale_preimage:${relativePath}:expected=${expected}:actual=${actual}`)
    this.name = "WorkspaceMutationStalePreimageError"
    this.relativePath = relativePath
    this.expected = expected
    this.actual = actual
  }
}

export function normalizeWorkspaceMutationExpectedPreimage(
  value: string | "absent" | null | undefined,
): string | "absent" | null {
  if (value === null || value === undefined) return null
  if (value === "absent" || WORKSPACE_MUTATION_SHA256_RE.test(value)) return value
  throw new Error("Invalid workspace mutation preimage token; expected lowercase SHA-256 or absent.")
}

/**
 * The TypeScript half of the stale-write guard.
 *
 * It takes a DIGEST rather than content on purpose: the digest that decides
 * freshness has to be the one the Rust kernel recomputes, and that one is taken
 * over the raw bytes on disk. Handing this function decoded text let a file
 * that is not valid UTF-8 pass here and then be refused by the kernel, which is
 * how a stale-preimage conflict reached the user as a raw kernel string.
 */
export function assertWorkspaceMutationPreimagesFresh(pendingWrites: Array<{
  relativePath: string
  previousContentSha256: string | null
  expectedPreviousContentSha256?: string | "absent" | null
}>) {
  for (const pendingWrite of pendingWrites) {
    const expected = normalizeWorkspaceMutationExpectedPreimage(
      pendingWrite.expectedPreviousContentSha256,
    )
    if (expected === null) continue
    const actual = pendingWrite.previousContentSha256 ?? "absent"
    if (expected !== actual) {
      throw new WorkspaceMutationStalePreimageError(
        pendingWrite.relativePath,
        expected,
        actual,
      )
    }
  }
}

/** The CAS digest of one workspace file, over the bytes exactly as they sit on disk. */
export function hashWorkspaceFileBytesSha256(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex")
}
