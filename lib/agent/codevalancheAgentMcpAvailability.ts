// Canonical dynamic model for MCP availability status and user-facing reasons.
//
// The tool host registry and tool policy catalog carry a STATIC availability
// default only — the fail-closed no-server reason imported from here — so the
// declarative catalog cannot retain a stale build claim. The per-server
// `enabled` switch in Codevalanche settings is the only availability authority;
// there is no hidden master flag. The provider still enforces its config and
// approval gates; this resolver gives product surfaces one closed
// status/reason projection. It grants no authority and mutates no descriptor.

export const CODEVALANCHE_AGENT_MCP_NO_SERVER_REASON =
  "No MCP server is enabled. Add and enable a Streamable HTTP server in Codevalanche settings."

export const CODEVALANCHE_AGENT_MCP_CALL_APPROVAL_REASON =
  "Each MCP tool call requires discovery and an exact one-time approval before it can run."

type CodevalancheAgentMcpToolAvailability =
  | Readonly<{ status: "available"; reason: null }>
  | Readonly<{ status: "requires_approval"; reason: string }>
  | Readonly<{ status: "unavailable"; reason: string }>

export type CodevalancheAgentMcpAvailability = Readonly<{
  search: CodevalancheAgentMcpToolAvailability
  call: CodevalancheAgentMcpToolAvailability
}>

/**
 * Resolve the live availability of `mcp_search` and `mcp_call`.
 *
 * - no enabled server -> both unavailable (fail-closed default).
 * - >=1 enabled server -> search available; call requires the exact per-call
 *   discovery + approval, so it is surfaced as `requires_approval`, not
 *   `available`, because no call may dispatch without that authority.
 */
export function resolveCodevalancheAgentMcpAvailability(input: Readonly<{
  enabledServerCount: number
}>): CodevalancheAgentMcpAvailability {
  if (!Number.isInteger(input.enabledServerCount) || input.enabledServerCount < 1) {
    return bothUnavailable(CODEVALANCHE_AGENT_MCP_NO_SERVER_REASON)
  }
  return Object.freeze({
    search: Object.freeze({ status: "available", reason: null }),
    call: Object.freeze({ status: "requires_approval", reason: CODEVALANCHE_AGENT_MCP_CALL_APPROVAL_REASON }),
  })
}

function bothUnavailable(reason: string): CodevalancheAgentMcpAvailability {
  const verdict = Object.freeze({ status: "unavailable", reason } as const)
  return Object.freeze({ search: verdict, call: verdict })
}
