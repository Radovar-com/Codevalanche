export class OperationAbortedError extends Error {
  code = "ABORT_ERR"

  constructor(message = "Operation aborted.") {
    super(message)
    this.name = "AbortError"
  }
}

export function isAbortError(error: unknown) {
  if (error instanceof OperationAbortedError) return true
  if (!error || typeof error !== "object") return false
  const candidate = error as { name?: unknown; code?: unknown }
  return candidate.name === "AbortError" || candidate.code === "ABORT_ERR"
}

export function throwIfAborted(signal?: AbortSignal | null) {
  if (!signal?.aborted) return
  throw new OperationAbortedError(readAbortReason(signal))
}

export async function withAbortSignal<T>(
  promise: Promise<T>,
  signal?: AbortSignal | null,
): Promise<T> {
  // The producer may abort synchronously while returning an already-created
  // promise. Consume its eventual rejection even though Stop wins the race.
  if (signal?.aborted) void promise.catch(() => undefined)
  throwIfAborted(signal)
  if (!signal) return promise

  return new Promise<T>((resolve, reject) => {
    let settled = false
    const cleanup = () => signal.removeEventListener("abort", onAbort)
    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(new OperationAbortedError(readAbortReason(signal)))
    }

    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      },
      (error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      },
    )
  })
}

export function delayWithAbort(ms: number, signal?: AbortSignal | null) {
  throwIfAborted(signal)
  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    const cleanup = () => {
      clearTimeout(timeout)
      signal?.removeEventListener("abort", onAbort)
    }
    const onAbort = () => {
      cleanup()
      reject(new OperationAbortedError(readAbortReason(signal)))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

function readAbortReason(signal?: AbortSignal | null) {
  const reason = (signal as { reason?: unknown } | undefined)?.reason
  return typeof reason === "string" && reason.trim()
    ? reason.trim()
    : "Operation aborted."
}
