/** Frozen reader: the product reads this output in Rust. Change it only with the wire itself. */
import { NATIVE_PROTOCOL_VERSION } from "../../../lib/generated/contracts/wire-constants/wire-constants.ts"

export function readCodevalancheNativeHostHelloAck(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const frame = value as Record<string, unknown>
  if (frame.type !== "hello_ack") return null
  if (frame.protocolVersion !== NATIVE_PROTOCOL_VERSION) return null
  const host = typeof frame.host === "string" ? frame.host.trim() : ""
  const hostVersion = typeof frame.hostVersion === "string" ? frame.hostVersion.trim() : ""
  if (!host || !hostVersion) return null
  if (!Array.isArray(frame.capabilities)) return null
  const capabilities: string[] = []
  for (const entry of frame.capabilities) {
    // An unreadable capability entry is refused rather than stringified: a
    // grant list the product cannot read is a grant list it must not honour.
    if (typeof entry !== "string") return null
    capabilities.push(entry)
  }
  const pid = frame.pid
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid < 1) return null
  return { protocolVersion: NATIVE_PROTOCOL_VERSION, host, hostVersion, capabilities, pid }
}
