// Zona Z — „model local fals”: un server pe 127.0.0.1 care vorbește ca LM Studio (GET /v1/models)
// și răspunde pe protocolul Anthropic Messages (POST /v1/messages), cum îl cere Claude Code pentru modele locale.
// Răspunsurile sunt scrise de probă (scenariu), deci rezultatul e exact și repetabil, fără model real.
import { expect } from '@playwright/test'
import http from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { ids, type JourneyApp } from '../../lib/user-journeys'

export type Turn = { system: string; messages: any[]; tools: any[]; model: string; stream: boolean; body: any }
export type Reply =
  | { text: string }
  | { tool: { name: string; input: Record<string, unknown> } }
  | { cut: string }        // trimite o parte din text, apoi închide conexiunea brusc
  | { status: number; body?: unknown }
  | { hang: true }         // nu răspunde deloc (agent „blocat”, până la oprire sau închiderea serverului)
  | { delay: number; then: Reply } // răspunde după `delay` ms (lasă timp pentru restart/oprire)

export type Script = (turn: Turn, helpers: TurnHelpers) => Reply

export type TurnHelpers = {
  lastUserText(): string
  hasToolResult(): boolean
  toolResults(): string[]
  toolNamed(suffix: string): string | null
  workingDirectory(): string | null
}

export type FakeModel = {
  port: number; base: string; modelId: string; label: string
  turns: Turn[]; requests: { method: string; url: string }[]
  script(next: Script): void; close(): Promise<void>
}

const textOf = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(part => part?.type === 'text' ? String(part.text ?? '') : '').join('\n') : ''

function helpers(turn: Turn): TurnHelpers {
  const users = turn.messages.filter(m => m?.role === 'user')
  const last = users[users.length - 1]
  const lastBlocks = Array.isArray(last?.content) ? last.content : []
  return {
    lastUserText: () => textOf(last?.content),
    hasToolResult: () => lastBlocks.some((b: any) => b?.type === 'tool_result'),
    toolResults: () => lastBlocks.filter((b: any) => b?.type === 'tool_result').map((b: any) => textOf(b.content) || String(b.content ?? '')),
    toolNamed: suffix => turn.tools.map(t => String(t?.name ?? '')).find(name => name === suffix || name.endsWith(`__${suffix}`) || name.endsWith(suffix)) ?? null,
    workingDirectory: () => {
      const all = turn.system + '\n' + turn.messages.map(m => textOf(m?.content)).join('\n')
      return all.match(/(?:Working directory|Primary working directory|cwd):\s*([^\n<]+)/iu)?.[1]?.trim() ?? null
    },
  }
}

function sse(res: http.ServerResponse, model: string, reply: { text: string } | { tool: { name: string; input: Record<string, unknown> } }, cut = false) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
  const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  send('message_start', { type: 'message_start', message: { id: `msg_${Date.now()}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1 } } })
  if ('text' in reply) {
    send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    const half = Math.ceil(reply.text.length / 2)
    send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply.text.slice(0, half) } })
    if (cut) { res.socket?.destroy(); return }
    send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply.text.slice(half) } })
    send('content_block_stop', { type: 'content_block_stop', index: 0 })
    send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 7 } })
  } else {
    send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_${Date.now()}`, name: reply.tool.name, input: {} } })
    send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(reply.tool.input) } })
    send('content_block_stop', { type: 'content_block_stop', index: 0 })
    send('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 9 } })
  }
  send('message_stop', { type: 'message_stop' })
  res.end()
}

function json(res: http.ServerResponse, model: string, reply: { text: string } | { tool: { name: string; input: Record<string, unknown> } }) {
  const content = 'text' in reply ? [{ type: 'text', text: reply.text }] : [{ type: 'tool_use', id: `toolu_${Date.now()}`, name: reply.tool.name, input: reply.tool.input }]
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ id: `msg_${Date.now()}`, type: 'message', role: 'assistant', model, content, stop_reason: 'text' in reply ? 'end_turn' : 'tool_use', stop_sequence: null, usage: { input_tokens: 12, output_tokens: 7 } }))
}

/** Pornește modelul fals. `messages: false` imită un server care nu are protocolul Anthropic (404). */
export async function fakeModel(code: string, script: Script, options: { messages?: boolean } = {}): Promise<FakeModel> {
  const modelId = `fals-${code.toLowerCase()}`
  const label = `Model fals ${code}`
  let current = script
  const turns: Turn[] = []
  const requests: FakeModel['requests'] = []
  const sockets = new Set<Socket>()
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const url = (req.url ?? '').split('?')[0]
      requests.push({ method: req.method ?? '', url: req.url ?? '' })
      if (req.method === 'GET' && /\/v1\/models$/u.test(url)) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ object: 'list', data: [{ id: modelId, object: 'model', label, loaded_context_length: 32768 }] }))
        return
      }
      if (req.method === 'POST' && /\/v1\/messages$/u.test(url) && options.messages !== false) {
        let body: any = {}
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { body = {} }
        if (typeof body.model !== 'string') { // sonda de protocol a aplicației: {"model":42,...}
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', param: 'model', message: 'model: Input should be a valid string' } }))
          return
        }
        const turn: Turn = { system: textOf(body.system), messages: Array.isArray(body.messages) ? body.messages : [], tools: Array.isArray(body.tools) ? body.tools : [], model: body.model, stream: body.stream === true, body }
        turns.push(turn)
        const respond = (reply: Reply): void => {
        if ('hang' in reply) return
        if ('delay' in reply) { setTimeout(() => { if (!res.destroyed && !res.writableEnded) respond(reply.then) }, reply.delay); return }
        if ('status' in reply) { res.writeHead(reply.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(reply.body ?? { type: 'error', error: { type: 'api_error', message: 'boom' } })); return }
        if ('cut' in reply) { sse(res, body.model, { text: reply.cut }, true); return }
        if (turn.stream) sse(res, body.model, reply); else json(res, body.model, reply)
        }
        respond(current(turn, helpers(turn)))
        return
      }
      if (req.method === 'POST' && /\/v1\/messages\/count_tokens$/u.test(url)) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"input_tokens":12}'); return }
      res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":{"type":"not_found_error","message":"not found"}}')
    })
  })
  server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)) })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()) })
  const port = (server.address() as AddressInfo).port
  return {
    port, base: `http://127.0.0.1:${port}`, modelId, label, turns, requests,
    script(next) { current = next },
    async close() { for (const s of sockets) s.destroy(); await new Promise<void>(r => server.close(() => r())) },
  }
}

/** Scenariul obișnuit: răspunde text; după un rezultat de unealtă, încheie cu `done`. */
export const answer = (text: string, done = text): Script => (_turn, h) => h.hasToolResult() ? { text: done } : { text }

/** Scenariul de agent: cere scrierea unui fișier cu unealta Write a lui Claude Code, apoi confirmă. */
export const writeFile = (relative: string, content: string, done: string, fallbackRoot?: string): Script => (turn, h) => {
  if (h.hasToolResult()) return { text: done }
  const write = h.toolNamed('Write')
  if (!write) return { text: 'Nu am primit unealta Write.' }
  const root = h.workingDirectory() ?? fallbackRoot
  const file_path = root ? `${root.replace(/[\\/]+$/u, '')}${root.includes('\\') ? '\\' : '/'}${relative}` : relative
  return { tool: { name: write, input: { file_path, content } } }
}

/** Alege modelul fals în selectorul din composer, după numele lui afișat. */
export async function chooseFakeModel(app: JourneyApp, fake: FakeModel) {
  await app.page.getByTestId(ids.modelTrigger).click()
  const all = app.page.getByTestId(ids.allModels)
  if (await all.isVisible()) await all.click()
  const menu = app.page.getByTestId(ids.modelMenu)
  const option = menu.locator('[data-testid^="codevalanche-model-picker-option-"], [data-testid^="playlist-model-"]').filter({ hasText: fake.label })
    .or(menu.getByRole('option', { name: new RegExp(fake.label, 'u') })).or(menu.getByRole('menuitemradio', { name: new RegExp(fake.label, 'u') })).first()
  await expect(option, 'Modelul local fals trebuie să apară în selector după detectare.').toBeVisible({ timeout: 45_000 })
  await option.click()
  await expect(menu).not.toBeVisible()
  await expect(app.page.getByTestId(ids.modelTrigger)).toContainText(fake.label)
}
