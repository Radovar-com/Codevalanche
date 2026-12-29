import { createHash } from "node:crypto"
import { canonicalizeCodevalancheAgentPersistedJson } from "../../lib/agent/codevalancheAgentPersistedJson.ts"
import { encodeSteerBody, type SteerScope } from "../../lib/agent/codevalancheSteerWire.ts"

/** The identities the engine writes on a steer receipt, for tests that answer in its place. */
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")
export const steerIntentKey = (scope: SteerScope) => sha256(canonicalizeCodevalancheAgentPersistedJson(scope))
export const steerBodyHash = (message: string, materials: readonly unknown[] = []) => sha256(encodeSteerBody(message, materials))
