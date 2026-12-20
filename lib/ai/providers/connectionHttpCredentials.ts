import type { CodevalancheConnectionCredentialProviderId } from "../codevalancheConnectionsContracts.ts"
import type { TextModelInvocationOptions } from "../textModelTypes.ts"
import { isTextModelPartialOutputError } from "../textModelPartialOutputError.ts"
import {
  assertCodevalancheConnectionRunCredentialsCurrent,
  createCodevalancheConnectionRunAbortSignal,
  readCodevalancheConnectionRunCredential,
  withCodevalancheConnectionRunCredentials,
} from "../../desktop/codevalancheConnectionsRunCredentials.ts"

/** Private invocation scope; neither credentials nor leases enter model results. */
export function runTextModelWithConnectionCredentials<T>(
  providerId: CodevalancheConnectionCredentialProviderId,
  options: Pick<TextModelInvocationOptions, "connectionId" | "signal">,
  invoke: (signal: AbortSignal | undefined) => Promise<T>,
  transport: { readonly bindLeaseAbortSignal?: boolean } = {},
): Promise<T> {
  return withCodevalancheConnectionRunCredentials({ providerId, connectionId: options.connectionId }, async () => {
    // Keep only this run's exact value for error redaction. A later fence must
    // refuse outbound work, but must not prevent sanitizing its failed attempt.
    const credential = readCodevalancheConnectionRunCredential(providerId)
    const lifetime = transport.bindLeaseAbortSignal
      ? createCodevalancheConnectionRunAbortSignal()
      : { signal: undefined, dispose() {} }
    const signal = options.signal && lifetime.signal
      ? AbortSignal.any([options.signal, lifetime.signal])
      : options.signal ?? lifetime.signal
    try {
      return await invoke(signal)
    } catch (error) {
      // Provider abort wrappers may replace the lease's reason with a generic
      // AbortError. Preserve the actual admission refusal before it reaches a
      // retry classifier, while retaining already committed partial output.
      if (!isTextModelPartialOutputError(error) && error instanceof Error && error.name === "AbortError") {
        assertCodevalancheConnectionRunCredentialsCurrent()
      }
      throw redactConnectionCredentialError(error, credential)
    } finally {
      lifetime.dispose()
    }
  })
}

/** Preserve typed errors and their codes while removing the captured value. */
function redactConnectionCredentialError(error: unknown, credential: string | undefined): unknown {
  if (!credential) return error
  let changed = false
  const copies = new WeakMap<object, object>()
  function redact(value: unknown, depth = 0): unknown {
    if (typeof value === "string") {
      const safe = value.split(credential!).join("[redacted]")
      if (safe !== value) changed = true
      return safe
    }
    if (!value || typeof value !== "object") return value
    const existing = copies.get(value)
    if (existing) return existing
    if (depth > 12) { changed = true; return "[redacted error detail]" }
    const copy = Array.isArray(value) ? [] : Object.create(Object.getPrototypeOf(value)) as object
    copies.set(value, copy)
    for (const name of Object.getOwnPropertyNames(value)) {
      if (Array.isArray(value) && name === "length") continue
      const descriptor = Object.getOwnPropertyDescriptor(value, name)!
      // Error evidence is data. Avoid invoking a provider-owned accessor while
      // sanitizing, or copying a serializer that could produce unsanitized data.
      if (!("value" in descriptor) || typeof descriptor.value === "function") continue
      Object.defineProperty(copy, String(redact(name)), { ...descriptor, value: redact(descriptor.value, depth + 1) })
    }
    return copy
  }
  const safe = redact(error)
  return changed ? safe : error
}
