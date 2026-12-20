"use client"

import { useEffect, useMemo, useRef, useState } from "react"

import {
  createAgentChatNativePermissionAdmissionSignal,
  readAgentChatNativePermissionAdmission,
  waitForAgentChatNativePermissionAdmission,
  type AgentChatNativePermissionAdmissionOutcome,
  type AgentChatNativePermissionAdmissionSnapshot,
  type AgentChatNativePermissionAdmissionState,
} from "./agentChatNativePermissionAdmission.ts"

/**
 * The permission admission as a stable handle (Lot C — C4): `read` answers from
 * the last COMMITTED render, `wait` resolves once the profile is current, could
 * not be read, or the bound ran out. Its identity never changes, so a callback
 * pinned for the side panel can hold it.
 */
export function useAgentChatNativePermissionAdmission(snapshot: AgentChatNativePermissionAdmissionSnapshot): {
  read: () => AgentChatNativePermissionAdmissionState
  wait: (timeoutMs?: number) => Promise<AgentChatNativePermissionAdmissionOutcome>
} {
  const latest = useRef(snapshot)
  const [signal] = useState(createAgentChatNativePermissionAdmissionSignal)
  useEffect(() => {
    latest.current = snapshot
    signal.notify()
  })
  return useMemo(() => {
    const read = () => readAgentChatNativePermissionAdmission(latest.current)
    return {
      read,
      wait: (timeoutMs?: number) => waitForAgentChatNativePermissionAdmission({
        read,
        subscribe: signal.subscribe,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      }),
    }
  }, [signal])
}
