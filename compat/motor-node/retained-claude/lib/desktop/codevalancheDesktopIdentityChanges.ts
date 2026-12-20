import { reportLegacyClaudeFailure } from "./legacyClaudeDiagnostics.ts"

type CodevalancheDesktopIdentityChange = Readonly<{
  kind: "signed_out" | "admitted"
  principal: Readonly<{ tenantId: string; userId: string }>
}>

type Observer = (change: CodevalancheDesktopIdentityChange) => void | Promise<void>
const CELL = Symbol.for("codevalanche.desktop.identityChanges.v1")
const observers = () => {
  const scope = globalThis as typeof globalThis & { [CELL]?: Set<Observer> }
  return scope[CELL] ??= new Set<Observer>()
}

/** Notifications invalidate captured authority; they never establish a session or register a native run. */
export function subscribeCodevalancheDesktopIdentityChanges(observer: Observer): () => void {
  const set = observers()
  set.add(observer)
  return () => { set.delete(observer) }
}

/** Called only by the existing identity-change boundary. Carry validated principal IDs, never credentials. */
export function publishCodevalancheDesktopIdentityChange(input: CodevalancheDesktopIdentityChange): void {
  const tenantId = typeof input?.principal?.tenantId === "string" ? input.principal.tenantId.trim() : ""
  const userId = typeof input?.principal?.userId === "string" ? input.principal.userId.trim() : ""
  if (!tenantId || !userId || !["signed_out", "admitted"].includes(input.kind)) return
  const change = Object.freeze({ kind: input.kind, principal: Object.freeze({ tenantId, userId }) })
  for (const observer of [...observers()]) {
    try { void Promise.resolve(observer(change)).catch(() => {}) } catch {
      // An observer cannot prevent revocation.
      reportLegacyClaudeFailure("identity-change-observer")
    }
  }
}
