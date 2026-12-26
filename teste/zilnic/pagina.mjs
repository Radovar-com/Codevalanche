// Cele două feluri în care proba vede și atinge fereastra aplicației construite, cu aceleași gesturi:
//   Windows: portul CDP pe care aplicația îl deschide numai în `--test-mode`; clicuri și taste trimise de WebView2.
//   Linux:   inspectorul WebKit (pornit din afara aplicației, vezi inspector-linux.c); clicuri și taste reale, prin X.
// Punctele probei (puncte.mjs) nu știu pe ce sistem rulează. Fără pachete: WebSocket și fetch vin cu Node.
import { execFileSync } from 'node:child_process'

import { getEnvironment } from '../../lib/config/environment.ts'
import { panaCand } from './panacand.mjs'

const XDOTOOL = '/usr/bin/xdotool', IMPORT = '/usr/bin/import'

/** O sesiune JSON-RPC peste WebSocket; `invelis` împachetează mesajele pentru ținta din inspectorul WebKit. */
class Fir {
  #ws; #id = 0; #asteapta = new Map(); #tinta = null; #invelit; #gata
  constructor(url, invelit) {
    this.#invelit = invelit
    this.#ws = new WebSocket(url)
    this.#gata = new Promise((resolve, reject) => {
      this.#ws.onerror = () => reject(new Error('legătura cu fereastra nu s-a deschis'))
      this.#ws.onopen = () => { if (!invelit) resolve() }
      this.#ws.onmessage = event => this.#primeste(JSON.parse(event.data), resolve)
      AbortSignal.timeout(10_000).addEventListener('abort', () => reject(new Error('fereastra nu a răspuns la legătură')))
      this.#ws.onclose = () => { for (const { reject: pica } of this.#asteapta.values()) pica(new Error('legătura cu fereastra s-a închis')); this.#asteapta.clear() }
    })
  }
  #raspuns(mesaj) {
    const cerere = this.#asteapta.get(mesaj.id)
    if (!cerere) return
    this.#asteapta.delete(mesaj.id)
    if (mesaj.error) cerere.reject(new Error(mesaj.error.message)); else cerere.resolve(mesaj.result)
  }
  #primeste(mesaj, gata) {
    if (!this.#invelit) return this.#raspuns(mesaj)
    if (mesaj.method === 'Target.targetCreated' && mesaj.params.targetInfo.type === 'page' && !mesaj.params.targetInfo.isProvisional) { this.#tinta = mesaj.params.targetInfo.targetId; gata() }
    else if (mesaj.method === 'Target.didCommitProvisionalTarget') { this.#tinta = mesaj.params.newTargetId; gata() }
    else if (mesaj.method === 'Target.dispatchMessageFromTarget') this.#raspuns(JSON.parse(mesaj.params.message))
  }
  async cere(method, params = {}, termen = 30_000) {
    await this.#gata
    const id = ++this.#id, mesaj = JSON.stringify({ id, method, params })
    return new Promise((resolve, reject) => {
      const ceas = setTimeout(() => { this.#asteapta.delete(id); reject(new Error(`fără răspuns la ${method}`)) }, termen)
      this.#asteapta.set(id, { resolve: value => { clearTimeout(ceas); resolve(value) }, reject: cause => { clearTimeout(ceas); reject(cause) } })
      this.#ws.send(this.#invelit ? JSON.stringify({ id: 1_000_000 + id, method: 'Target.sendMessageToTarget', params: { targetId: this.#tinta, message: mesaj } }) : mesaj)
    })
  }
  inchide() { this.#ws.close() }
}

async function tintaWindows(port) {
  const tinte = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const studio = tinte.find(tinta => tinta.type === 'page' && new URL(tinta.url).pathname === '/studio')
  if (!studio) throw new Error('fereastra Studio nu e încă deschisă')
  return new Fir(studio.webSocketDebuggerUrl, false)
}

async function tintaLinux(port) {
  const html = await (await fetch(`http://127.0.0.1:${port}/`)).text()
  const randuri = [...html.matchAll(/targeturl">([^<]*)<.*?host \+ '(\/socket\/[^']+)'/gsu)]
  const studio = randuri.find(rand => rand[1].includes('/studio'))
  if (!studio) throw new Error('fereastra Studio nu e încă deschisă')
  return new Fir(`ws://127.0.0.1:${port}${studio[2]}`, true)
}

export class Pagina {
  #fir = null
  constructor({ port, ecran = null, windows = process.platform === 'win32' }) { this.port = port; this.ecran = ecran; this.windows = windows }

  async leaga(termen = 60_000, pas = 250) {
    this.#fir?.inchide()
    let cauza
    const legata = await panaCand(async () => {
      try {
        this.#fir = await (this.windows ? tintaWindows : tintaLinux)(this.port)
        if (await this.js(() => document.readyState === 'complete' && location.pathname === '/studio' && !window.__pleaca)) return true
      } catch (error) { cauza = error }
      // Inspectorul acceptă o singură legătură pe fereastră: cea rămasă de la o încercare ar bloca-o pe următoarea.
      this.#fir?.inchide()
      return false
    }, termen, pas)
    if (legata) return this
    throw new Error(`nu m-am putut lega de fereastra aplicației: ${cauza?.message ?? 'necunoscut'}`)
  }
  inchide() { this.#fir?.inchide(); this.#fir = null }

  /** Rulează `functie(...argumente)` în pagină și întoarce valoarea ei, inclusiv a unei promisiuni. */
  async js(functie, ...argumente) {
    const cod = `(${functie})(...${JSON.stringify(argumente)})`
    if (this.windows) {
      const { result, exceptionDetails } = await this.#fir.cere('Runtime.evaluate', { expression: cod, returnByValue: true, awaitPromise: true })
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text)
      return result.value
    }
    // Inspectorul WebKit nu așteaptă promisiuni în `evaluate`: valoarea se pune deoparte și se citește.
    const cheie = `__proba_${Math.random().toString(36).slice(2)}`
    const citeste = async expression => {
      const { result, wasThrown } = await this.#fir.cere('Runtime.evaluate', { expression, returnByValue: true })
      if (wasThrown) throw new Error(result.description ?? String(result.value))
      return result.value
    }
    await citeste(`(()=>{const s=window[${JSON.stringify(cheie)}]={};Promise.resolve().then(()=>${cod}).then(v=>{s.v=v;s.g=1},e=>{s.e=String(e?.stack??e);s.g=1})})()`)
    const stare = await panaCand(async () => {
      const stare = await citeste(`(()=>{const s=window[${JSON.stringify(cheie)}];if(!s)return{pierdut:true};if(!s.g)return null;delete window[${JSON.stringify(cheie)}];return s})()`)
      if (stare?.pierdut) throw new Error('pagina s-a reîncărcat în timpul citirii')
      return stare
    }, 60_000, 20)
    if (!stare) throw new Error('pagina nu a terminat citirea în 60 s')
    if (stare.e) throw new Error(stare.e)
    return stare.v
  }

  #x(...argumente) { return execFileSync(XDOTOOL, argumente.map(String), { encoding: 'utf8', env: this.#mediu() }) }
  #mediu() { return { ...getEnvironment(), DISPLAY: this.ecran } }

  async clicLa(x, y) {
    if (!this.windows) {
      const [fx, fy] = await this.js(() => [window.screenX, window.screenY])
      // Fără --sync: când mouse-ul e deja acolo, xdotool ar aștepta 15 s o mișcare care nu mai vine.
      this.#x('mousemove', Math.round(fx + x), Math.round(fy + y), 'sleep', 0.04, 'click', 1)
      return
    }
    const buton = { x, y, button: 'left', clickCount: 1 }
    await this.#fir.cere('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    await this.#fir.cere('Input.dispatchMouseEvent', { type: 'mousePressed', ...buton })
    await this.#fir.cere('Input.dispatchMouseEvent', { type: 'mouseReleased', ...buton })
  }

  /** Fereastra înapoi pe tot ecranul probei, dacă s-a mutat: altfel butoanele de jos rămân în afara lui. */
  asazaFereastra() {
    if (this.windows) return
    const fereastra = this.#x('search', '--onlyvisible', '--name', '^Codevalanche$').trim().split('\n').at(-1)
    if (!/Position: 0,0 .*Geometry: 1440x900/su.test(this.#x('getwindowgeometry', fereastra))) this.#x('windowmove', fereastra, 0, 0, 'windowsize', fereastra, 1440, 900, 'windowactivate', fereastra)
  }

  /** Pleacă la altă adresă. Pagina veche se poate închide înainte să apuce să răspundă; asta nu e o greșeală. */
  async mergiLa(adresa) {
    try { await this.js(adresa => { window.__pleaca = true; location.assign(adresa) }, adresa) } catch (cauza) { if (!cauza.message.includes('reîncărcat')) throw cauza }
    await this.leaga()
  }

  async scrie(text) {
    if (!this.windows) { this.#x('type', '--delay', 8, '--', text); return }
    for (const litera of text) await this.#fir.cere('Input.dispatchKeyEvent', { type: 'char', text: litera })
  }

  /** Taste cu nume: Enter, Escape. */
  async tasta(nume) {
    if (!this.windows) { this.#x('key', '--clearmodifiers', nume === 'Enter' ? 'Return' : nume); return }
    const [, litera] = /^ctrl\+([a-z])$/u.exec(nume) ?? []
    if (litera) {
      const tasta = { key: litera, code: `Key${litera.toUpperCase()}`, windowsVirtualKeyCode: litera.toUpperCase().charCodeAt(0), modifiers: 2 }
      await this.#fir.cere('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...tasta })
      await this.#fir.cere('Input.dispatchKeyEvent', { type: 'keyUp', ...tasta })
      return
    }
    const cod = { Enter: 13, Escape: 27 }[nume]
    const tasta = { key: nume, code: nume, windowsVirtualKeyCode: cod, nativeVirtualKeyCode: cod }
    await this.#fir.cere('Input.dispatchKeyEvent', { type: 'keyDown', ...tasta, ...(nume === 'Enter' ? { text: '\r' } : {}) })
    await this.#fir.cere('Input.dispatchKeyEvent', { type: 'keyUp', ...tasta })
  }

  /** Dreptunghiul elementului vizibil, adus în ecran, sau null. */
  async loc(selector, text = null) {
    return this.js((selector, text) => {
      const vizibil = element => { const r = element.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(element).visibility !== 'hidden' }
      const nume = element => (element.getAttribute('aria-label') || element.innerText || element.title || '').trim().replace(/\s+/gu, ' ')
      const element = [...document.querySelectorAll(selector)].find(candidat => vizibil(candidat) && (text === null || nume(candidat) === text || nume(candidat).includes(text)))
      if (!element) return null
      element.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      const r = element.getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, oprit: element.disabled === true || element.getAttribute('aria-disabled') === 'true' }
    }, selector, text)
  }

  async clic(selector, { text = null, termen = 20_000 } = {}) {
    const loc = await this.asteapta(async () => { const l = await this.loc(selector, text); return l && !l.oprit ? l : null }, `${selector}${text ? ` „${text}”` : ''} de apăsat`, termen)
    await this.clicLa(loc.x, loc.y)
  }

  /**
   * Clic până când câmpul primește tastele. Pe un calculator ocupat, un clic dat cât pagina abia se deschide se poate
   * pierde, iar omul apasă încă o dată; un câmp care nu le primește nici după mai multe clicuri e stricat.
   */
  async punePeTaste(selector) {
    for (let clicuri = 5; ; clicuri -= 1) {
      await this.clic(selector)
      try {
        await this.asteapta(() => this.js(s => document.hasFocus() && document.activeElement?.matches(s), selector), `${selector} să primească tastele`, 2000, 20)
        return
      } catch (cauza) {
        if (clicuri === 1) throw cauza
      }
    }
  }

  /** Întreabă până primește o valoare adevărată. Termenul e o plasă, nu o măsură: spune ce lipsea, nu cât a durat. */
  async asteapta(citire, ce, termen = 60_000, pas = 100) {
    let cauza = null
    const valoare = await panaCand(async () => {
      try { const valoare = await citire(); cauza = null; return valoare } catch (error) { cauza = error; return null }
    }, termen, pas)
    if (valoare) return valoare
    throw new Error(`nu a apărut: ${ce}${cauza ? ` (${cauza.message.split('\n')[0]})` : ''}`)
  }

  async poza(fisier) {
    if (!this.windows) { execFileSync(IMPORT, ['-window', 'root', fisier], { stdio: 'pipe', env: this.#mediu() }); return }
    const { data } = await this.#fir.cere('Page.captureScreenshot', { format: 'png' })
    const { writeFileSync } = await import('node:fs')
    writeFileSync(fisier, Buffer.from(data, 'base64'))
  }
}
