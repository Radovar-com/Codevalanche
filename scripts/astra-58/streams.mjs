/** Counters only: never keep responses/readers in a diagnostic Map. */
export function installStreamAccounting() {
  const fetchOriginal = globalThis.fetch
  let responses = 0, activeBodies = 0, openReaders = 0
  globalThis.__astra58Streams = { stats: () => ({ responses, activeBodies, openReaders }) }
  globalThis.fetch = async (...args) => {
    const response = await fetchOriginal(...args)
    if (!response.headers.get('content-type')?.includes('text/event-stream') || !response.body) return response
    responses++; activeBodies++
    let finished = false
    const finish = () => { if (!finished) { finished = true; activeBodies-- } }
    const body = response.body, getReader = body.getReader.bind(body)
    body.getReader = (...options) => {
      const reader = getReader(...options), read = reader.read.bind(reader), cancel = reader.cancel.bind(reader), release = reader.releaseLock.bind(reader)
      let released = false
      openReaders++
      reader.read = async (...args) => { try { const result = await read(...args); if (result.done) finish(); return result } catch (error) { finish(); throw error } }
      reader.cancel = async (...args) => { try { return await cancel(...args) } finally { finish() } }
      reader.releaseLock = () => { release(); if (!released) { released = true; openReaders-- } }
      return reader
    }
    return response
  }
}
