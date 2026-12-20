/** Bound each MCP exchange before the SDK parses JSON or SSE. */
export function boundedSupabaseFetch(fetchImpl: typeof fetch): typeof fetch {
  return async (input, init) => {
    const response = await fetchImpl(input, { ...init, redirect: "error" })
    if (!response.body) return response
    const reader = response.body.getReader()
    let bytes = 0
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const part = await reader.read()
          if (part.done) {
            controller.close()
            return
          }
          bytes += part.value.byteLength
          if (bytes > 1_048_576) {
            await reader.cancel()
            throw new Error("supabase_result_too_large")
          }
          controller.enqueue(part.value)
        } catch (error) {
          controller.error(error)
        }
      },
      cancel(reason) {
        return reader.cancel(reason)
      },
    })
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
  }
}
