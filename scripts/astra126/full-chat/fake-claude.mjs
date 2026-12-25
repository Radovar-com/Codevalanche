#!/usr/bin/env node
/** Measurement-only Claude Code stdio peer. No provider HTTP or account access. */
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'

const args = process.argv.slice(2)
const argument = name => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : null }
const version = '2.1.296'
const defaultModel = 'claude-sonnet-4-5'
const model = argument('--model') || defaultModel
const sessionId = argument('--session-id') || argument('--resume') || randomUUID()
const send = value => process.stdout.write(JSON.stringify(value) + '\n')
const declaredModels = [{ value: defaultModel, displayName: 'Measurement Claude', description: 'Deterministic measurement peer', resolvedModel: defaultModel, supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] }]

if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write(`${version} (Claude Code)\n`)
} else if (args[0] === 'auth' && args[1] === 'status') {
  send({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: 'astra126@example.invalid', subscriptionType: 'pro', organizationId: 'astra126-synthetic-organization' })
} else if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write('Usage: claude [options]\n--permission-mode <mode> (choices: "default", "acceptEdits", "bypassPermissions", "plan")\n--input-format <format> (choices: text, stream-json)\n--output-format <format> (choices: text, json, stream-json)\n')
} else {
  let hooks = {}, sequence = 0, tail = Promise.resolve()
  const callbacks = new Map()
  const respond = (requestId, response) => send({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } })
  const emitInit = () => {
    send({ type: 'system', subtype: 'init', session_id: sessionId, parent_tool_use_id: null, cwd: process.cwd(), model, tools: [], mcp_servers: [], slash_commands: [], permissionMode: argument('--permission-mode') || 'default', claude_code_version: version, apiKeySource: 'none', uuid: randomUUID() })
  }
  const stopHook = async () => {
    const callbackId = hooks.Stop?.[0]?.hookCallbackIds?.[0]
    if (!callbackId) return
    const requestId = `astra126_stop_${++sequence}`
    await new Promise(resolve => {
      const timer = setTimeout(() => { callbacks.delete(requestId); resolve() }, 5000)
      callbacks.set(requestId, () => { clearTimeout(timer); resolve() })
      send({ type: 'control_request', request_id: requestId, request: { subtype: 'hook_callback', callback_id: callbackId, input: { hook_event_name: 'Stop', session_id: sessionId, cwd: process.cwd(), stop_hook_active: false } } })
    })
  }
  const turn = async frame => {
    emitInit() // Claude Code opens every turn with an init, not only the first.
    const content = frame.message?.content
    const prompt = typeof content === 'string' ? content : Array.isArray(content) ? content.filter(item => item?.type === 'text').map(item => item.text).join('\n') : ''
    const index = /ASTRA126-PROMPT-(\d+)/u.exec(prompt)?.[1] || String(++sequence)
    const answer = `ASTRA126-ANSWER-${index}\n\nPreserve the input contract and verify the result.\n\n\`\`\`typescript\nconst result = ${index}\n\`\`\``
    const base = { session_id: sessionId, parent_tool_use_id: null }
    const messageId = `msg_astra126_${index}`
    const usage = { input_tokens: 12, output_tokens: 8, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
    if (args.includes('--replay-user-messages')) send({ type: 'user', ...base, uuid: randomUUID(), message: { role: 'user', content } })
    send({ type: 'stream_event', ...base, event: { type: 'message_start', message: { id: messageId, type: 'message', role: 'assistant', model, content: [], usage } } })
    send({ type: 'stream_event', ...base, event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } })
    const part = Math.ceil(answer.length / 3)
    for (let at = 0; at < answer.length; at += part) send({ type: 'stream_event', ...base, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answer.slice(at, at + part) } } })
    send({ type: 'stream_event', ...base, event: { type: 'content_block_stop', index: 0 } })
    send({ type: 'stream_event', ...base, event: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: usage.output_tokens } } })
    send({ type: 'stream_event', ...base, event: { type: 'message_stop' } })
    send({ type: 'assistant', ...base, uuid: randomUUID(), message: { id: messageId, type: 'message', role: 'assistant', model, content: [{ type: 'text', text: answer }], stop_reason: 'end_turn', stop_sequence: null, usage } })
    await stopHook()
    send({ type: 'result', subtype: 'success', ...base, uuid: randomUUID(), is_error: false, result: answer, duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage, modelUsage: { [model]: { inputTokens: 12, outputTokens: 8, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0, contextWindow: 200000, maxOutputTokens: 64000 } } })
  }
  const input = createInterface({ input: process.stdin })
  input.on('line', line => {
    if (!line.trim()) return
    let frame
    try { frame = JSON.parse(line) } catch { return }
    if (frame.type === 'control_response') { callbacks.get(frame.response?.request_id)?.(); callbacks.delete(frame.response?.request_id); return }
    if (frame.type === 'control_request') {
      const request = frame.request || {}
      if (request.subtype === 'initialize') { hooks = request.hooks || {}; respond(frame.request_id, { commands: [], models: declaredModels, account: { email: 'astra126@example.invalid', organization: 'astra126-synthetic-organization' }, output_styles: ['default'], available_output_styles: ['default'] }) }
      else if (request.subtype === 'get_settings') respond(frame.request_id, { applied: { model, permissionMode: argument('--permission-mode') || 'default', ultracodeAvailable: false } })
      else if (request.subtype === 'generate_session_title') respond(frame.request_id, { title: 'Measurement conversation' })
      else respond(frame.request_id, {})
      return
    }
    if (frame.type === 'user') tail = tail.then(() => turn(frame))
  })
  input.on('close', () => { void tail.finally(() => process.stdout.end()) })
}
