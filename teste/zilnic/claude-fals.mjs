// Un Claude Code fals pentru proba zilnică: vorbește protocolul CLI-ului pe stdin/stdout, fără rețea și fără consum.
// Scrie în `jurnal.jsonl`, lângă el, fiecare pornire și fiecare mesaj primit: după jurnal judecă proba.
// Fișierele din `comenzi/` îi spun când să termine, ca proba să nu depindă de cât de repede merge calculatorul.
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { setInterval as laFiecare } from 'node:timers/promises'

const AICI = import.meta.dirname
const VERSIUNE = '2.1.296'
const argumente = process.argv.slice(2)
const argument = nume => { const i = argumente.indexOf(nume); return i < 0 ? null : argumente[i + 1] }
const noteaza = (fel, date) => appendFileSync(path.join(AICI, 'jurnal.jsonl'), JSON.stringify({ t: Date.now(), pid: process.pid, cine: 'claude', fel, ...date }) + '\n')
const comanda = nume => existsSync(path.join(AICI, 'comenzi', nume))
const trimite = mesaj => process.stdout.write(JSON.stringify(mesaj) + '\n')
// Fișierul se copiază singur în profilul probei, deci nu împarte ajutorul din panacand.mjs.
async function panaCand(conditie, termen) {
  const limita = Date.now() + termen
  for await (const _ of laFiecare(50)) if (conditie() || Date.now() >= limita) return
}

const model = argument('--model') || 'claude-haiku-4-5'
const sesiune = argument('--session-id') || argument('--resume') || randomUUID()
const cont = { email: 'proba@example.invalid', organization: 'proba', subscriptionType: 'max' }

// Aplicația pornește CLI-ul și ca să-i citească modelele, fără unelte și fără conversație.
const citesteLista = argumente.includes('-p') && argument('--mcp-config') === '{"mcpServers":{}}'
const fel = argumente.includes('--version') || argumente.includes('-v') ? 'versiune'
  : argumente[0] === 'auth' ? 'cont'
    : argumente.includes('--help') || argumente.includes('-h') ? 'ajutor'
      : citesteLista ? 'lista' : 'conversatie'
noteaza('pornit', { pentru: fel })

/**
 * Lista de modele se citește cu `--version`, `--help` și o pornire fără unelte. Cu `tine-lista`, niciuna nu răspunde
 * până nu ajunge un mesaj la agent: aplicația renunță la un pas după câteva secunde și trece la următorul.
 */
async function tineLista() {
  if (!['lista', 'versiune', 'ajutor'].includes(fel) || !comanda('tine-lista')) return
  const inainte = readFileSync(path.join(AICI, 'jurnal.jsonl'), 'utf8').length
  await panaCand(() => readFileSync(path.join(AICI, 'jurnal.jsonl'), 'utf8').slice(inainte).includes('"fel":"mesaj"'), 15_000)
}

function conversatie() {
  const raspunde = (request_id, response) => trimite({ type: 'control_response', response: { subtype: 'success', request_id, response } })
  const consum = { input_tokens: 12, output_tokens: 8, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  const baza = { session_id: sesiune, parent_tool_use_id: null }
  let oprit = false, numar = 0, rand = Promise.resolve(), carlige = {}
  const asteptari = new Map()
  const intreaba = request => new Promise(resolve => {
    const id = `proba_${++numar}`
    asteptari.set(id, resolve)
    AbortSignal.timeout(5000).addEventListener('abort', resolve)
    trimite({ type: 'control_request', request_id: id, request })
  })

  async function spune(bucati) {
    const id = `msg_${randomUUID().slice(0, 8)}`
    const eveniment = event => trimite({ type: 'stream_event', ...baza, event })
    let spus = ''
    eveniment({ type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], usage: consum } })
    eveniment({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    for await (const text of bucati) { spus += text; eveniment({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }) }
    trimite({ type: 'assistant', ...baza, uuid: randomUUID(), message: { id, type: 'message', role: 'assistant', model, content: [{ type: 'text', text: spus }], stop_reason: null, stop_sequence: null, usage: consum } })
    eveniment({ type: 'content_block_stop', index: 0 })
    eveniment({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } })
    eveniment({ type: 'message_stop' })
    return spus
  }

  /** `LUCREAZA <cod>`: lucrează până apare `comenzi/gata-<cod>` sau până e oprit. `MUT` nu scrie nimic până atunci. */
  async function* cuvinte(text) {
    // Keep the full turn in the recording. Only the current request drives the simulator.
    const end = '\n[End of earlier conversation history]\n\n'
    const boundary = text.startsWith('[Earlier conversation history]\n') ? text.indexOf(end) : -1
    const current = boundary < 0 ? text : text.slice(boundary + end.length)
    const lucru = /LUCREAZA (MUT )?(\w+)/u.exec(current)
    if (lucru) {
      if (!lucru[1]) yield `Lucrez la ${lucru[2]}. `
      await panaCand(() => oprit || comanda(`gata-${lucru[2]}`), 120_000)
      if (!oprit) yield `TERMINAT ${lucru[2]}`
      return
    }
    yield 'Am primit '
    yield /\b[A-Z]+-\d+\b/u.exec(current)?.[0] ?? 'mesajul'
  }

  async function tura(mesaj) {
    oprit = false
    const continut = mesaj.message?.content
    const parti = typeof continut === 'string' ? [{ type: 'text', text: continut }] : continut ?? []
    const text = parti.filter(parte => parte?.type === 'text').map(parte => parte.text).join('\n')
    // Claude Code 2.1.357 își anunță fiecare tură cu „init”, nu numai pe prima; după el aplicația știe că tura veche s-a încheiat.
    trimite({ type: 'system', subtype: 'init', ...baza, uuid: randomUUID(), cwd: process.cwd(), model, tools: [], mcp_servers: [], slash_commands: [], permissionMode: argument('--permission-mode') || 'default', claude_code_version: VERSIUNE, apiKeySource: 'none' })
    trimite({ type: 'system', subtype: 'status', ...baza, uuid: randomUUID(), status: 'requesting' })
    if (argumente.includes('--replay-user-messages')) trimite({ type: 'user', ...baza, uuid: mesaj.uuid ?? randomUUID(), isReplay: true, message: { role: 'user', content: continut } })
    const spus = await spune(cuvinte(text))
    const laSfarsit = carlige.Stop?.[0]?.hookCallbackIds?.[0]
    if (laSfarsit && !oprit) await intreaba({ subtype: 'hook_callback', callback_id: laSfarsit, input: { hook_event_name: 'Stop', session_id: sesiune, cwd: process.cwd(), stop_hook_active: false } })
    if (oprit) trimite({ type: 'user', ...baza, uuid: randomUUID(), message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } })
    noteaza(oprit ? 'oprit' : 'terminat', { spus })
    const comun = { type: 'result', ...baza, uuid: randomUUID(), duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage: consum }
    trimite(oprit ? { ...comun, subtype: 'error_during_execution', is_error: true, modelUsage: {}, terminal_reason: 'aborted_streaming' }
      : { ...comun, subtype: 'success', is_error: false, result: spus, terminal_reason: 'completed', modelUsage: { [model]: { inputTokens: 12, outputTokens: 8, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0, contextWindow: 200_000, maxOutputTokens: 64_000 } } })
  }

  async function cerere(id, request) {
    const peste = zile => new Date(Date.now() + zile * 86_400_000).toISOString()
    if (request.subtype === 'initialize') {
      carlige = request.hooks ?? {}
      await tineLista()
      const modele = [{ value: 'claude-haiku-4-5', displayName: 'Haiku', description: 'proba', resolvedModel: 'claude-haiku-4-5', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] }]
      return raspunde(id, { commands: [], models: modele, account: cont, output_styles: ['default'], available_output_styles: ['default'] })
    }
    if (request.subtype === 'interrupt') { oprit = true; noteaza('oprire', {}); return raspunde(id, {}) }
    if (request.subtype === 'get_settings') return raspunde(id, { applied: { model, permissionMode: argument('--permission-mode') || 'default', ultracodeAvailable: false } })
    if (request.subtype === 'generate_session_title') return raspunde(id, { title: 'Proba' })
    if (request.subtype === 'get_usage') return raspunde(id, { subscription_type: 'max', rate_limits_available: true, rate_limits: { five_hour: { utilization: 5, resets_at: peste(0.1) }, seven_day: { utilization: 5, resets_at: peste(2) } } })
    raspunde(id, {})
  }

  const intrare = createInterface({ input: process.stdin })
  intrare.on('line', linie => {
    let mesaj
    try { mesaj = JSON.parse(linie) } catch { return }
    if (mesaj.type === 'control_response') { asteptari.get(mesaj.response?.request_id)?.(); asteptari.delete(mesaj.response?.request_id) }
    else if (mesaj.type === 'control_request') void cerere(mesaj.request_id, mesaj.request ?? {})
    else if (mesaj.type === 'user') {
      const continut = mesaj.message?.content
      const parti = typeof continut === 'string' ? [{ type: 'text', text: continut }] : continut ?? []
      noteaza('mesaj', { sesiune, model: argument('--model') || 'fără model', cwd: process.cwd(), text: parti.map(parte => parte?.text ?? '').join('\n').slice(0, 4000), parti: parti.map(parte => parte?.type) })
      rand = rand.then(() => tura(mesaj)).catch(error => noteaza('eroare', { mesaj: String(error?.stack) }))
    }
  })
  intrare.on('close', () => { oprit = true; void rand.finally(() => process.stdout.end()) })
}

if (fel === 'versiune' || fel === 'ajutor') await tineLista()
if (fel === 'versiune') process.stdout.write(`${VERSIUNE} (Claude Code)\n`)
else if (fel === 'cont') trimite({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: cont.email, subscriptionType: 'max', organizationId: 'proba' })
else if (fel === 'ajutor') process.stdout.write('Usage: claude [options]\n--permission-mode <mode> (choices: "default", "acceptEdits", "bypassPermissions", "plan")\n--input-format <format> (choices: text, stream-json)\n--output-format <format> (choices: text, json, stream-json)\n')
else conversatie()
