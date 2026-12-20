import { readCodevalancheMissionsEvent, type CodevalancheMissionsEventKey } from "./codevalancheStudioPeerMessagePresentation.ts"

/**
 * B2 (mandat „ordinea mesajelor”, 5 Dec 2026): the Coordinator's conversation shows only its forms: the human
 * dialogue, the delegations, the blockers, the reports and the conclusion. The engine's heartbeat rows (a long step,
 * a restart after a cut-off, a late diagnostic, a merge still in progress) and the echoes of the owner's own actions
 * elsewhere (closed, reopened, renamed, deleted, wrote to an agent) stay in the record the Coordinator reads; on
 * screen they would bury what Maintainer has to see. Blockers, delegations and results keep their lines.
 */
const CODEVALANCHE_STUDIO_COORDINATOR_QUIET_EVENTS: ReadonlySet<CodevalancheMissionsEventKey | string> = new Set([
  "agentLongStep", "agentRestarted", "agentLateDiagnostic", "mergeWaiting", "mergeResolving",
  "ownerClosed", "ownerReopened", "ownerRenamed", "ownerDeleted", "ownerWrote",
])

/** A stored row of the Coordinator's chat that is not one of its forms. */
export function isCodevalancheStudioCoordinatorQuietRow(entry: { id: string; body: string } | null | undefined): boolean {
  const event = entry ? readCodevalancheMissionsEvent(entry.id, entry.body) : null
  return !!event && CODEVALANCHE_STUDIO_COORDINATOR_QUIET_EVENTS.has(event.key)
}
