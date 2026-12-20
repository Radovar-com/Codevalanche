/** A paste is one ordered operation, transported through bounded host requests. */
const MAX_WRITE_CHARS = 65_536
export async function writeCodevalancheDesktopPtyInput(input: {
  sessionId: string
  data: string
  active: () => boolean
  write: (sessionId: string, data: string) => Promise<{ ok: boolean; error?: string }>
}): Promise<{ ok: true } | { ok: false; error: string }> {
  for (let start = 0; start < input.data.length;) {
    if (!input.active()) return { ok: false, error: "pty_input_session_ended" }
    let end = Math.min(input.data.length, start + MAX_WRITE_CHARS)
    const last = input.data.charCodeAt(end - 1)
    const next = input.data.charCodeAt(end)
    if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1
    try {
      const result = await input.write(input.sessionId, input.data.slice(start, end))
      if (!result.ok) return { ok: false, error: result.error ?? "pty_input_refused" }
    } catch {
      // The effect may be unknown: never retry an input command automatically.
      return { ok: false, error: "pty_input_transport_failed" }
    }
    start = end
  }
  return { ok: true }
}
