"use client"

/**
 * When the identity under a mounted Studio changes, the Studio has to STOP —
 * before the reload, not after it.
 *
 * When an account session is restored during startup, the visible tenant can change.
 * Boot opens `/studio` while the account session is still being restored off
 * the main thread, so the first document is rendered for the Guest tenant and
 * its panels mount against a Guest workspace — in the local tenant. After the account session was restored, the document that was already on screen kept its
 * pollers running against the Guest workspace, and the sidecar recorded eight
 * `permission.denied` audit events in the next 6.5 s — git, ai-review-decisions,
 * studio-ui-state, studio-files, prompt-queue (twice), preview, conversations —
 * every one of them `workspace.read` refused with reason `cross-tenant`.
 *
 * The refusals are correct: the tenant check is doing its job, and nothing here
 * weakens it. What was wrong is that the Studio kept asking. The chrome already
 * reloads on an identity change, but the reload is observed only after the
 * session endpoint has been re-read and React has re-rendered, and the document
 * keeps polling throughout that window and beyond.
 *
 * So the decision is taken from the NATIVE state frame, which carries the new
 * identity directly (`user.tenantId` / `user.userId`) and arrives first. A frame
 * that names a different tenant, or a different user inside the same tenant, is
 * proof that everything on screen belongs to the previous identity: the caller
 * unmounts the Studio subtree at once — which is what runs every panel's poller
 * cleanup — and only then reloads.
 *
 * It is deliberately CONSERVATIVE. A frame that names the identity already on
 * screen, a frame with no user (an older host, or a phase that carries none), a
 * frame arriving before the first session read has settled: all of them keep the
 * Studio exactly where it is. The existing tenant-change reload stays as the
 * backstop for hosts that publish no user at all, so nothing depends on this
 * frame being present.
 */

export type CodevalancheStudioIdentityHandoffSession = {
  tenantId: string
  userId: string
  accountTenantId?: string
  accountUserId?: string
}

export type CodevalancheStudioIdentityHandoffFrame = {
  phase?: string
  user?: {
    tenantId?: string | null
    userId?: string | null
  } | null
}

export type CodevalancheStudioIdentityHandoffDecision = "stay" | "supersede"

function normalizeIdentitySegment(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

/** Who a window is showing: whose projects, and which account opened them. */
export function codevalancheStudioIdentityKey(session: CodevalancheStudioIdentityHandoffSession): string {
  return [session.tenantId, session.accountTenantId ?? "", session.accountUserId ?? session.userId].join("\n")
}

/**
 * `stay` unless the frame names an identity that is demonstrably not the one on
 * screen. Never guesses: an absent field is never treated as "different".
 */
export function decideCodevalancheStudioIdentityHandoff(input: {
  session: CodevalancheStudioIdentityHandoffSession | null
  frame: CodevalancheStudioIdentityHandoffFrame | null | undefined
}): CodevalancheStudioIdentityHandoffDecision {
  const session = input.session
  const frame = input.frame
  // Nothing is mounted against an identity yet: the first read is still what
  // decides what renders, and it reads the session itself.
  if (!session) return "stay"
  if (!frame || frame.phase !== "success") return "stay"
  const frameTenantId = normalizeIdentitySegment(frame.user?.tenantId)
  const frameUserId = normalizeIdentitySegment(frame.user?.userId)
  // A host that publishes no identity in the frame tells us nothing about
  // whether it changed. The session re-read still reloads on a tenant change.
  if (!frameTenantId && !frameUserId) return "stay"
  // The native frame names the account; its session may open the local projects.
  if (frameTenantId && frameTenantId !== (session.accountTenantId ?? session.tenantId)) return "supersede"
  if (frameUserId && frameUserId !== (session.accountUserId ?? session.userId)) return "supersede"
  return "stay"
}
