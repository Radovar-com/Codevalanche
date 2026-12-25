// Pentru Codex proba folosește CLI-ul adevărat din aplicația construită; fals e doar serverul lui, pe 127.0.0.1.
// Autentificarea e inventată, cu chei fără semnătură și fără nicio valoare, iar adresa serverului e scrisă în
// config.toml al profilului de probă. Nimic nu pleacă de pe calculator și nu se consumă nimic.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import https from 'node:https'
import path from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

import { certificatDeProba } from './certificat.mjs'

const CONT = '00000000-0000-4000-8000-00000000c0de'
const MODEL = 'gpt-6-sol'

function cheieFaraValoare() {
  const parte = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${parte({ alg: 'none', typ: 'JWT' })}.${parte({
    sub: 'proba', email: 'proba@example.invalid', exp: 4_102_444_800,
    'https://api.openai.com/auth': { chatgpt_account_id: CONT, chatgpt_user_id: 'proba', chatgpt_plan_type: 'pro' },
  })}.${Buffer.from('fara-semnatura').toString('base64url')}`
}

export function pregatesteCodex(home, port) {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const cheie = cheieFaraValoare()
  writeFileSync(path.join(home, 'auth.json'), JSON.stringify({
    auth_mode: 'chatgpt', OPENAI_API_KEY: null,
    tokens: { id_token: cheie, access_token: cheie, refresh_token: 'fara-valoare', account_id: CONT },
    last_refresh: new Date().toISOString(),
  }), { mode: 0o600 })
  writeFileSync(path.join(home, 'config.toml'), [
    `openai_base_url = "https://127.0.0.1:${port}/v1"`,
    `chatgpt_base_url = "https://127.0.0.1:${port}/backend-api/"`,
    '',
  ].join('\n'), { mode: 0o600 })
}

const textul = item => typeof item?.content === 'string' ? item.content : (item?.content ?? []).map(part => part?.text ?? '').join('\n')

/** Serverul: ține minte fiecare cerere și răspunde cu cuvintele cerute de probă. */
export async function pornesteServerulCodex(jurnal) {
  const cereri = [], porniri = []
  let numar = 0
  const { ca, cert, key } = certificatDeProba()
  const server = https.createServer({ cert, key }, (request, response) => {
    const bucati = []
    request.on('data', bucata => bucati.push(bucata))
    request.on('end', () => {
      const cale = new URL(request.url, 'http://127.0.0.1').pathname
      const noteaza = extra => { if (jurnal) appendFileSync(jurnal, JSON.stringify({ t: Date.now(), cine: 'codex', cerere: `${request.method} ${request.url}`, ...extra }) + '\n') }
      // Codex întreabă întâi pe ce server lucrează contul; fără răspuns nu pornește deloc.
      if (request.method === 'GET' && cale.endsWith('/accounts/check')) {
        noteaza({})
        porniri.push(Date.now())
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          accounts: [{ id: CONT, plan_type: 'pro', workspace_backend_origin: `https://${request.headers.host}`, account_routing_override: 'NO_CONSTRAINT', name: 'Proba', structure: 'personal' }],
          account_ordering: [CONT], default_account_id: CONT,
        }))
        return
      }
      if (request.method !== 'POST' || !cale.endsWith('/responses')) {
        noteaza({})
        response.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"message":"serverul de proba nu are ruta aceasta"}}')
        return
      }
      let corp = {}
      const octeti = Buffer.concat(bucati)
      try { corp = JSON.parse((request.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(octeti) : octeti).toString('utf8')) } catch { /* o cerere stricată rămâne fără text și pică proba */ }
      const mesaje = (corp.input ?? []).filter(item => item.role === 'user').map(textul)
      const cerere = { la: Date.now(), conversatie: String(corp.prompt_cache_key ?? ''), model: String(corp.model ?? ''), instructiuni: String(corp.instructions ?? ''), dezvoltator: (corp.input ?? []).filter(item => item.role === 'developer').map(textul).join('\n'), mesaje, ultimul: mesaje.at(-1) ?? '', intreaga: JSON.stringify(corp) }
      cereri.push(cerere)
      noteaza({ conversatie: cerere.conversatie, model: cerere.model, mesaje: mesaje.length, ultimul: cerere.ultimul.slice(-200) })
      const id = `resp_proba_${++numar}`, text = `RASPUNS-CODEX-${numar}`
      cerere.raspuns = text
      const item = { id: `msg_proba_${numar}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const trimite = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
      trimite('response.created', { response: { id, object: 'response', status: 'in_progress', output: [] } })
      trimite('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', content: [] } })
      trimite('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: text })
      trimite('response.output_item.done', { output_index: 0, item })
      trimite('response.completed', { response: { id, object: 'response', status: 'completed', output: [item], usage: { input_tokens: 12, input_tokens_details: { cached_tokens: 0 }, output_tokens: 4, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 16 } } })
      response.end()
    })
  })
  // Codex încearcă întâi o legătură WebSocket; refuzată limpede, trece singur pe HTTP.
  server.on('upgrade', (_, socket) => socket.end('HTTP/1.1 426 Upgrade Required\r\nconnection: close\r\ncontent-length: 0\r\n\r\n'))
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return { ca, port: server.address().port, cereri, porniri, model: MODEL, opreste: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }) }
}
