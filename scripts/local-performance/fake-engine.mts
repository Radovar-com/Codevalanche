import { createServer } from "node:http"
import { performance } from "node:perf_hooks"
import { setTimeout as delay } from "node:timers/promises"

export const FAKE_ANSWER = "Local engines reuse stable prefixes and produce visible words without repeating work."
export const FAKE_DELAYS = { loadMs: 350, promptTokenMs: 0.45, wordMs: 15, eofMs: 120 }
// An explicit synthetic tokenizer, unrelated to any GGUF tokenizer.
const tokens = (value: string) => value.match(/[\p{L}\p{N}_]+|[^\s]/gu) ?? []

export async function startFakeLocalEngine(delayScale: number) {
  let loaded = false
  let previous: string[] = []
  const sleep = (ms: number) => delay(ms * delayScale)
  const load = async () => {
    if (loaded) return 0
    const start = performance.now()
    await sleep(FAKE_DELAYS.loadMs)
    loaded = true
    return performance.now() - start
  }
  const server = createServer(async (req, res) => {
    try {
      if (req.url === "/prewarm" && req.method === "POST") {
        res.setHeader("content-type", "application/json")
        res.end(JSON.stringify({ loadMs: await load() }))
        return
      }
      if (req.url !== "/v1/chat/completions" || req.method !== "POST") { res.writeHead(404).end(); return }
      let raw = ""
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      const loadMs = await load()
      const prompt = tokens(JSON.stringify({ tools: body.tools, messages: body.messages }))
      let cached = 0
      if (body.cache_prompt !== false) while (cached < Math.min(prompt.length, previous.length) && prompt[cached] === previous[cached]) cached++
      // llama-server also evaluates at least the last token of a full match.
      cached = Math.min(cached, Math.max(0, prompt.length - 1))
      const evaluated = prompt.length - cached
      res.setHeader("content-type", "text/event-stream")
      res.setHeader("x-bench-load-ms", String(loadMs))
      res.flushHeaders()
      const frame = (value: unknown) => res.write(`data: ${JSON.stringify(value)}\n\n`)
      frame({ choices: [{ delta: { role: "assistant" } }] })
      const promptStart = performance.now()
      await sleep(evaluated * FAKE_DELAYS.promptTokenMs)
      const promptMs = performance.now() - promptStart
      frame({ choices: [{ delta: { reasoning_content: "checking" } }] })
      const decodeStart = performance.now()
      for (const word of FAKE_ANSWER.split(" ")) {
        await sleep(FAKE_DELAYS.wordMs)
        frame({ choices: [{ delta: { content: `${word} ` } }] })
      }
      const predictedMs = performance.now() - decodeStart
      frame({ choices: [{ delta: {}, finish_reason: "stop" }] })
      frame({ choices: [], usage: { prompt_tokens: prompt.length, completion_tokens: 12, total_tokens: prompt.length + 12, prompt_tokens_details: { cached_tokens: cached } }, timings: { prompt_n: evaluated, prompt_ms: promptMs, predicted_n: 12, predicted_ms: predictedMs } })
      previous = body.cache_prompt === false ? [] : prompt
      res.write("data: [DONE]\n\n")
      await sleep(FAKE_DELAYS.eofMs)
      res.end()
    } catch { if (!res.headersSent) res.writeHead(500); res.end() }
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("bench_listen_failed")
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) },
  }
}
