/**
 * Reads one OpenAI-compatible answer stream for the bench. `true` means a whole
 * answer arrived: nothing malformed, no error frame, a finish marker or `[DONE]`,
 * and some visible text. Reasoning never counts as visible text.
 */
export async function readAnswerStream(
  body: ReadableStream<Uint8Array> | null | undefined,
  onText: (text: string) => void,
  chunkTimeoutMs: number,
): Promise<boolean> {
  const reader = body?.getReader()
  if (!reader) return false
  const decoder = new TextDecoder()
  let pending = "", visible = "", finished = false, ended = false, failed = false
  const take = (raw: string) => {
    const line = raw.trim()
    if (!line || ended) return
    const data = line.startsWith("data:") ? line.slice(5).trim() : line
    if (data === "[DONE]") { finished = ended = true; return }
    let frame: any
    try { frame = JSON.parse(data) } catch { failed = true; return }
    if (!frame || typeof frame !== "object" || Array.isArray(frame) || frame.error) { failed = true; return }
    const choice = frame.choices?.[0]
    if (typeof choice?.finish_reason === "string" && choice.finish_reason) finished = true
    const text = choice?.delta?.content ?? choice?.message?.content
    if (typeof text === "string" && text) { visible += text; onText(text) }
  }
  while (!ended) {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), chunkTimeoutMs) })
    const read = await Promise.race([reader.read(), late]).finally(() => clearTimeout(timer))
    if (read === null) { failed = true; break }
    pending += read.done ? decoder.decode() : decoder.decode(read.value, { stream: true })
    const lines = pending.split(/\r?\n/u)
    pending = read.done ? "" : lines.pop() ?? ""
    lines.forEach(take)
    if (read.done) return finished && !failed && visible.trim().length > 0
  }
  // `[DONE]` can come before the connection closes; do not wait for it.
  void reader.cancel().catch(() => undefined)
  return finished && !failed && visible.trim().length > 0
}
