/**
 * Which workspace an answer belongs to, on both ends of the wire.
 *
 * WHAT WAS WRONG. Preview start/stop, the preview poller, and every
 * Search/Replace request captured `workspaceId` at call time and then
 * dispatched whatever came back into the CURRENT reducer. Switching projects
 * while one of those was in flight — preview start takes seconds, a workspace
 * search over a large tree takes longer — delivered project A's preview session
 * or A's search report into project B's panel. Search/Replace was worse: its
 * reducer was never reset on a workspace change, so A's matches sat there ready
 * to be replaced in B.
 *
 * TWO INDEPENDENT CHECKS, because either one alone can be fooled:
 *
 *  1. A GENERATION counter, bumped on every workspace change. A response whose
 *     generation is stale is dropped, even if it names the right workspace —
 *     this also covers A → B → A, where the id matches again but the panel has
 *     been reset twice in between.
 *  2. The WORKSPACE THE SERVER ANSWERED FOR, echoed in the payload. The client
 *     compares it with the workspace it is still on, so a misrouted or
 *     retargeted response is refused rather than believed.
 *
 * And the requests themselves are aborted on switch, so a workspace change
 * stops the work instead of merely ignoring it.
 *
 * The server half is the same idea from the other side: a request may declare
 * the workspace it BELIEVES it is talking to, and the route refuses when that
 * disagrees with the workspace it resolved. A client that has moved on can
 * therefore be told so, instead of quietly doing real work (starting a dev
 * server, rewriting files) on behalf of a screen that no longer exists.
 */

/** The field name on both the query string and the JSON body. */
export const CODEVALANCHE_WORKSPACE_AUTHORITY_FIELD = "expectedWorkspaceId"

const CODEVALANCHE_WORKSPACE_AUTHORITY_MISMATCH_CODE = "workspace_authority_mismatch"

type CodevalancheWorkspaceAuthorityVerdict =
  | { ok: true }
  | { ok: false; code: typeof CODEVALANCHE_WORKSPACE_AUTHORITY_MISMATCH_CODE; expected: string; actual: string }

/**
 * Server side: does this request still believe it is talking to the workspace
 * the route resolved?
 *
 * A request that declares nothing is accepted — the field is additive, and an
 * older client or an internal caller must not start failing.
 */
export function verifyCodevalancheWorkspaceRequestAuthority(input: {
  routeWorkspaceId: string
  expectedWorkspaceId?: unknown
}): CodevalancheWorkspaceAuthorityVerdict {
  const expected = typeof input.expectedWorkspaceId === "string"
    ? input.expectedWorkspaceId.trim()
    : ""
  if (!expected) return { ok: true }
  const actual = input.routeWorkspaceId.trim()
  return expected === actual
    ? { ok: true }
    : { ok: false, code: CODEVALANCHE_WORKSPACE_AUTHORITY_MISMATCH_CODE, expected, actual }
}

/**
 * Client side: may this response be applied to what is on screen right now?
 *
 * `payloadWorkspaceId` is `undefined` when talking to a server that does not
 * echo it yet; the generation check still stands, so an upgrade adds a second
 * guard rather than being required for the first.
 */
export function isCodevalancheWorkspaceResponseCurrent(input: {
  requestGeneration: number
  currentGeneration: number
  requestWorkspaceId: string
  currentWorkspaceId: string | null
  payloadWorkspaceId?: unknown
}): boolean {
  if (input.requestGeneration !== input.currentGeneration) return false
  if (input.requestWorkspaceId !== input.currentWorkspaceId) return false
  if (typeof input.payloadWorkspaceId === "string" && input.payloadWorkspaceId.trim()) {
    return input.payloadWorkspaceId.trim() === input.requestWorkspaceId
  }
  return true
}
