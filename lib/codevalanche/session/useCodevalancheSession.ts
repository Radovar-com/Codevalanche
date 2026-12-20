import { useSyncExternalStore } from "react"

import {
  getCodevalancheSessionServerSnapshot,
  getCodevalancheSessionSnapshot,
  refreshCodevalancheSession,
  subscribeToCodevalancheSession,
  type CodevalancheSessionSnapshot,
} from "./codevalancheSessionStore.ts"

export {
  beginCodevalancheSessionBoundRequest,
  mayCodevalancheSessionBoundRequestPublish,
  type CodevalancheSessionBoundRequest,
  CODEVALANCHE_SESSION_REAUTH_ATTEMPTS,
  CODEVALANCHE_SESSION_REAUTH_RETRY_MS,
  CODEVALANCHE_SESSION_READ_DEADLINE_MS,
  announceCodevalancheSessionSignOut,
  parseCodevalancheSessionClientResponse,
  refreshCodevalancheSession,
  resetCodevalancheSessionStoreForTesting,
  type CodevalancheSession,
  type CodevalancheSessionClientErrorKind,
  type CodevalancheSessionSnapshot,
  type CodevalancheSessionStatus,
} from "./codevalancheSessionStore.ts"

/**
 * The renderer's view of the session, as a SELECTOR over one lifecycle.
 *
 * Every call site used to get its own machine — see the header of
 * `codevalancheSessionStore.ts` for what five of them cost on one boot. The
 * returned shape is unchanged for the existing consumers (`session`,
 * `isLoading`, `error`, `errorKind`, `mutate`) and adds the typed lifecycle the
 * plan's transition table asks for: `status`, `authorized`, `sessionGeneration`.
 *
 * `authorized` is the one that matters for correctness: an identity kept on
 * screen while a re-read is failing is NOT permitted access, and a caller that
 * gates an action must read `authorized`, never `session !== null`.
 */
export function useCodevalancheSession() {
  const snapshot = useSyncExternalStore(
    subscribeToCodevalancheSession,
    getCodevalancheSessionSnapshot,
    getCodevalancheSessionServerSnapshot,
  )
  return {
    session: snapshot.session,
    status: snapshot.status,
    authorized: snapshot.authorized,
    isLoading: snapshot.isLoading,
    error: snapshot.error,
    errorKind: snapshot.errorKind,
    sessionGeneration: snapshot.sessionGeneration,
    mutate: refreshCodevalancheSession,
  }
}

/**
 * The same lifecycle, narrowed. Use it where a component only needs one field:
 * a selector that returns a primitive re-renders that component only when THAT
 * field changes, instead of on every frame the session read publishes.
 */
export function useCodevalancheSessionSelector<Value>(
  selector: (snapshot: CodevalancheSessionSnapshot) => Value,
): Value {
  return useSyncExternalStore(
    subscribeToCodevalancheSession,
    () => selector(getCodevalancheSessionSnapshot()),
    () => selector(getCodevalancheSessionServerSnapshot()),
  )
}
