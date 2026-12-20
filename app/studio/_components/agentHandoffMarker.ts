import { isCodevalancheProviderDriverId, type CodevalancheProviderDriverId } from '../../../lib/ai/providerIdentity.ts'

/**
 * The first line of a handoff message (owner, 8 Nov 2026): the transcript draws it as a thin
 * "Context handoff  A -> B" line with each provider's real mark, and never as text.
 *
 * The tag carries both sides' identity, so the line never guesses a provider from a label
 * or from words in any language. Its inner text is the person's own-language sentence the
 * next agent reads. A message without the tag (handoffs made before it existed) shows as before.
 */
export type AgentHandoffMarker = {
  fromLabel: string; fromDriver: CodevalancheProviderDriverId | null
  toLabel: string; toDriver: CodevalancheProviderDriverId | null
}

const TAG = 'context-handoff'
const escape = (value: string) => value.replace(/&/gu, '&amp;').replace(/"/gu, '&quot;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/[\r\n]+/gu, ' ')
const unescape = (value: string) => value.replace(/&quot;/gu, '"').replace(/&lt;/gu, '<').replace(/&gt;/gu, '>').replace(/&amp;/gu, '&')

export function buildAgentHandoffMarkerLine(marker: AgentHandoffMarker & { text: string }): string {
  return `<${TAG} from="${escape(marker.fromLabel)}" from-provider="${marker.fromDriver ?? ''}" to="${escape(marker.toLabel)}" to-provider="${marker.toDriver ?? ''}">${escape(marker.text)}</${TAG}>`
}

const LINE = new RegExp(`^<${TAG} from="([^"]*)" from-provider="([^"]*)" to="([^"]*)" to-provider="([^"]*)">[^<\\n]*</${TAG}>[ \\t]*(?:\\r?\\n|$)`, 'u')
const driver = (value: string) => isCodevalancheProviderDriverId(value) ? value : null

/**
 * f22: whether the next agent took the handoff over, read from the run the
 * handoff message started: finished = taken over, still going = handing over,
 * failed or stopped = not taken over. A handoff whose run is unknown (older
 * history) shows no state, as before.
 */
export type AgentHandoffState = 'taken' | 'handing' | 'not_taken'
export function readAgentHandoffState(runStatus: string | null | undefined): AgentHandoffState | null {
  switch (runStatus) {
    case 'finished': case 'completed': case 'complete': case 'succeeded': case 'success': case 'done':
    case 'external_diff_ready': case 'external_diff_decided':
      return 'taken'
    case 'idle': case 'queued': case 'running': case 'running_external_agent': case 'waiting_remote_approval':
    case 'waiting_user_input': case 'cancel_requested':
      return 'handing'
    case 'failed': case 'error': case 'cancelled': case 'canceled': case 'interrupted': case 'stopped':
      return 'not_taken'
    default:
      return null
  }
}

/** The marker at the very start of a message, and the words after it; `null` for every other message. */
export function readAgentHandoffMarker(body: string | null | undefined): (AgentHandoffMarker & { rest: string }) | null {
  if (typeof body !== 'string') return null
  const match = LINE.exec(body)
  if (!match) return null
  return { fromLabel: unescape(match[1]!), fromDriver: driver(match[2]!), toLabel: unescape(match[3]!), toDriver: driver(match[4]!),
    rest: body.slice(match[0].length).replace(/^\s+/u, '') }
}
