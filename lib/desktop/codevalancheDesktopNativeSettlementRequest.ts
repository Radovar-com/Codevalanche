
// Lightweight carrier-side verifier. It does not load workspace/journal code
// during private bootstrap or read-only metadata discovery.
const ISSUED = Symbol.for("codevalanche.desktop.nativeSettlementRequests.v1")
const cells = globalThis as typeof globalThis & { [ISSUED]?: WeakSet<object> }
const issued = cells[ISSUED] ??= new WeakSet<object>()
const ABSENCE = Symbol.for("codevalanche.desktop.nativeUnpublishedRequests.v1")
const absenceCells = globalThis as typeof globalThis & { [ABSENCE]?: WeakSet<object> }
const absenceIssued = absenceCells[ABSENCE] ??= new WeakSet<object>()
export function isVerifiedCodevalancheNativeUnpublishedRequest(value: unknown): boolean {
  return typeof value === "object" && value !== null && absenceIssued.has(value)
}
export function isVerifiedCodevalancheNativeSettlementRequest(value: unknown): boolean {
  return typeof value === "object" && value !== null && issued.has(value)
}
