import { useEffect, useRef } from "react"
import { createAgentChatSettledRunRefresh, type AgentChatSettledRunRefresh } from "./agentChatSettledRunRefresh.ts"

/** The container's one gate, kept for as long as it is mounted; `refresh` is the first render's. */
export function useAgentChatSettledRunRefresh(refresh: () => void) {
  const gate = useRef<AgentChatSettledRunRefresh | null>(null)
  if (!gate.current) gate.current = createAgentChatSettledRunRefresh({ refresh })
  useEffect(() => () => gate.current?.cancel(), [])
  return gate.current.request
}
