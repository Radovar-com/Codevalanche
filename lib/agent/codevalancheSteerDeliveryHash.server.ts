import { createHash } from 'node:crypto'
import { canonicalizeCodevalancheAgentPersistedJson as canonical } from './codevalancheAgentPersistedJson.ts'
import { encodeSteerBody, type SteerScope } from './codevalancheSteerWire.ts'

/** Server-only hashing. Browser callers use the public Wire WebCrypto encoder. */
export const steerHash = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex')
export function steerRunKey(scope: SteerScope) { const { intentId: _intentId, ...run } = scope; return steerHash(run) }
export const steerIntentKey = (scope: SteerScope) => steerHash(scope)
export const steerBodyHash = (message: string, materials: readonly unknown[] = []) => createHash('sha256').update(encodeSteerBody(message, materials)).digest('hex')
