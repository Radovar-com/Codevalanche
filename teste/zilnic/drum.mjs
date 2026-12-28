// Gesturile unui om, comune tuturor punctelor: intră ca Guest, deschide o conversație, alege modelul, scrie, trimite.
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { panaCand } from './panacand.mjs'

export const CASUTA = '[data-testid=codevalanche-composer-editor-row] textarea'
export const TRIMITE = '[data-testid=playlist-composer-send]'
export const OPRESTE = '[data-testid=playlist-composer-stop]'
const MODEL = '[data-testid=playlist-model-picker-trigger]'

export class Drum {
  constructor(aplicatie, codex) { this.aplicatie = aplicatie; this.codex = codex }
  get p() { return this.aplicatie.pagina }

  async api(cale, metoda = 'GET', corp = undefined, antete = {}) {
    const raspuns = await this.p.js(async (cale, metoda, corp, antete) => {
      const r = await fetch(cale, { method: metoda, credentials: 'same-origin', cache: 'no-store', headers: { ...(corp ? { 'content-type': 'application/json' } : {}), ...antete }, ...(corp ? { body: JSON.stringify(corp) } : {}) })
      return { stare: r.status, versiune: r.headers.get('x-codevalanche-settings-revision'), date: await r.json().catch(() => null) }
    }, cale, metoda, corp ?? null, antete)
    if (raspuns.stare >= 400) throw new Error(`${metoda} ${cale.split('?')[0]} a răspuns ${raspuns.stare} ${JSON.stringify(raspuns.date)?.slice(0, 200)}`)
    return raspuns
  }

  /** Guest, fără turul de bun venit; se încheie când aplicația arată panoul ei. */
  async intraCaGuest() {
    const pasi = ['welcome-skip-for-now', 'codevalanche-first-run-start', 'codevalanche-onboarding-resume-later']
    let ultimul = Date.now(), apasat = null
    await this.p.asteapta(async () => {
      for (const pas of pasi) {
        const loc = await this.p.loc(`[data-testid=${pas}]`)
        if (!loc || loc.oprit) continue
        // Același buton se apasă din nou numai dacă a rămas acolo o secundă.
        if (apasat !== pas || Date.now() - ultimul > 1000) { await this.p.clicLa(loc.x, loc.y); ultimul = Date.now(); apasat = pas }
        return false
      }
      return Date.now() - ultimul > 2500 && await this.p.loc('[data-testid=project-tab-app-menu]')
    }, 'aplicația după intrarea ca Guest', 90_000, 200)
  }

  async setari() {
    const { date, versiune } = await this.api('/api/codevalanche-desktop/settings')
    return { setari: date.settings ?? date, versiune: versiune ?? String(date.revision ?? '') }
  }

  async schimbaSetari(schimbare) {
    const { setari, versiune } = await this.setari()
    await this.api('/api/codevalanche-desktop/settings', 'PUT', { ...setari, ...schimbare(setari) }, { 'x-codevalanche-settings-revision': versiune })
  }

  opresteMascota() { return this.schimbaSetari(setari => ({ companion: { ...setari.companion, enabled: false } })) }

  async proiect(nume) {
    const rootDir = path.join(this.aplicatie.live, 'projects', nume)
    mkdirSync(rootDir, { recursive: true })
    writeFileSync(path.join(rootDir, 'README.md'), `# ${nume}\n`)
    for (const argumente of [['init', '-q', '-b', 'main'], ['add', '-A'], ['-c', 'user.name=Proba', '-c', 'user.email=proba@example.invalid', 'commit', '-q', '-m', 'inceput']]) execFileSync('git', argumente, { cwd: rootDir, stdio: 'pipe' })
    const { date } = await this.api('/api/codevalanche/workspaces', 'POST', { name: nume, rootDir, startRequestId: `csr_zilnic_${nume}`, templateId: 'general_code_project', fidelityMode: 'close', primarySource: 'src_prompt', brief: '' })
    return { id: date.workspace.id, nume, rootDir }
  }

  /** „New project” din fereastră: numai numele, fără folder, fără descriere și fără Coordinator. */
  async proiectDinFereastra(nume) {
    await this.p.mergiLa('/studio')
    // Din meniul „No folder” de sub căsuță: merge și când omul nu are încă niciun proiect.
    await this.p.asteapta(async () => {
      if (await this.p.loc('[role=menuitem]', 'New project')) return true
      await this.p.clic('button[aria-label="Project context"]')
      return false
    }, '„New project” în meniul folderului', 20_000, 1500)
    await this.p.clic('[role=menuitem]', { text: 'New project' })
    await this.p.punePeTaste('[data-testid=new-hub-name]')
    await this.p.scrie(nume)
    await this.p.clic('[data-testid=new-project-coordinator-switch]')
    await this.p.clic('[data-testid=new-hub-create]')
    await this.p.asteapta(async () => !(await this.p.loc('[data-testid=new-hub-dialog]')) && this.p.loc(CASUTA), `proiectul „${nume}” deschis după creare`, 45_000)
  }

  async conversatie(proiect, titlu) {
    const { date } = await this.api(`/api/codevalanche/workspaces/${proiect.id}/conversations`, 'POST', { title: titlu })
    const conversatie = { id: date.conversation.id, proiect, titlu }
    await this.deschide(conversatie)
    return conversatie
  }

  async deschide(conversatie) {
    this.p.asazaFereastra()
    await this.p.mergiLa(`/studio?workspaceId=${conversatie.proiect.id}&conversationId=${conversatie.id}`)
    await this.p.asteapta(async () => await this.p.js(() => new URL(location.href).searchParams.get('conversationId')) === conversatie.id && this.p.loc(CASUTA), 'căsuța conversației')
  }

  modelulScris() { return this.p.js(s => document.querySelector(s)?.getAttribute('aria-label') ?? '', MODEL) }

  async alege(numele) {
    await this.p.asteapta(() => this.p.loc(MODEL), 'butonul modelului')
    if ((await this.modelulScris()).includes(numele.replace('GPT-', ''))) return
    const raft = numele.includes('GPT') ? 'OpenAI' : 'Claude'
    // Meniul își mai așază rafturile cât se deschide: se apasă din nou până când raftul arată modelul.
    const model = await this.p.asteapta(async () => {
      const loc = await this.p.loc('[role=menuitemradio]', numele)
      if (loc) return loc
      const tab = await this.p.loc('[role=tab]', raft)
      const tinta = tab ?? await this.p.loc(MODEL)
      if (tinta) await this.p.clicLa(tinta.x, tinta.y)
      return null
    }, `modelul ${numele} în listă`, 30_000, 700)
    await this.p.clicLa(model.x, model.y)
    await this.p.tasta('Escape')
    await this.p.asteapta(() => this.p.loc(MODEL, numele.replace('GPT-', '')), `modelul ${numele} ales`, 10_000)
  }

  /** După o pornire butonul spune o clipă „Loading”, apoi alt model, și abia la urmă pe cel ales. Mesajul trimis înainte e alt punct al probei. */
  async asteaptaModelulAles(numele) {
    await this.p.asteapta(async () => (await this.modelulScris()).includes(numele) && !await panaCand(async () => !(await this.modelulScris()).includes(numele), 500), `modelul ${numele} pe buton, după pornire`, 30_000)
  }

  /** Rândul „Automatic” al raftului: modelul rămâne la alegerea CLI-ului. */
  async alegeAutomat(raft) {
    await this.p.asteapta(() => this.p.loc(MODEL), 'butonul modelului')
    const rand = `[data-native-automatic=true][data-testid^="playlist-model-${raft === 'OpenAI' ? 'codex' : 'claude-code'}--"]`
    const gasit = await this.p.asteapta(async () => {
      const loc = await this.p.loc(rand)
      if (loc) return loc
      const tinta = await this.p.loc('[role=tab]', raft) ?? await this.p.loc(MODEL)
      if (tinta) await this.p.clicLa(tinta.x, tinta.y)
      return null
    }, `„Automatic” la ${raft}`, 30_000, 700)
    await this.p.clicLa(gasit.x, gasit.y)
    await this.p.tasta('Escape')
    await this.p.asteapta(() => this.p.loc(MODEL, 'Automatic'), `„Automatic” ales la ${raft}`, 10_000)
  }

  scrisInCasuta() { return this.p.js(s => [...document.querySelectorAll(s)].find(c => c.offsetParent)?.value ?? '', CASUTA) }

  async scrie(text) {
    for (let incercari = 2; ; incercari -= 1) {
      try {
        await this.p.punePeTaste(CASUTA)
        await this.p.scrie(text)
        await this.p.asteapta(async () => (await this.scrisInCasuta()).endsWith(text), `„${text}” în căsuță`, 10_000)
        return
      } catch (cauza) {
        // După o actualizare, fereastra cu noutățile se poate deschide chiar peste scris; omul o închide și scrie din nou.
        const noutati = await this.p.loc('[role=dialog] button', 'Got it')
        // Imediat după prima pornire fereastra poate pierde o clipă tastatura; omul apasă iar în căsuță. A doua oară e un defect.
        const faraTastatura = !(await this.p.js(() => document.hasFocus()))
        if (incercari === 1 || !(noutati || faraTastatura)) throw cauza
        if (noutati) {
          await this.p.clicLa(noutati.x, noutati.y)
          await this.p.asteapta(async () => !(await this.p.loc('[role=dialog]')), 'fereastra cu noutățile închisă', 10_000)
        }
        await this.goleste()
      }
    }
  }

  /** Text pe mai multe rânduri, ca la lipire. */
  async lipeste(text) {
    await this.p.punePeTaste(CASUTA)
    await this.p.js((s, text) => { [...document.querySelectorAll(s)].find(c => c.offsetParent).focus(); document.execCommand('insertText', false, text) }, CASUTA, text)
    await this.p.asteapta(async () => (await this.scrisInCasuta()).endsWith(text.slice(-20)), 'textul lipit în căsuță', 10_000)
  }

  async goleste() {
    await this.p.punePeTaste(CASUTA)
    await this.p.js(() => { document.activeElement.select?.(); document.execCommand('delete') })
    await this.p.asteapta(async () => !(await this.scrisInCasuta()), 'căsuța golită', 5000)
  }

  async trimite(text) {
    await this.scrie(text)
    const la = Date.now()
    await this.p.tasta('Enter')
    return la
  }

  async ataseaza(nume, continut) {
    await this.p.js((nume, continut) => {
      const camp = [...document.querySelectorAll('input[type=file][multiple]')].find(c => !c.hasAttribute('webkitdirectory'))
      const fisiere = new DataTransfer()
      fisiere.items.add(new File([continut], nume, { type: 'text/plain' }))
      camp.files = fisiere.files
      camp.dispatchEvent(new Event('change', { bubbles: true }))
    }, nume, continut)
    await this.p.asteapta(() => this.peEcran(nume), `fișierul ${nume} lângă căsuță`, 15_000)
  }

  /** Fișierele de lângă căsuță și dacă vreunul încă se încarcă. */
  fisiere() {
    return this.p.js(() => {
      const banda = [...document.querySelectorAll('[data-testid=studio-pending-file-attachments]')].find(una => una.offsetParent)
      return { nume: [...banda?.querySelectorAll('[title]') ?? []].filter(una => una.parentElement === banda).map(una => una.title.replace(/ \([^()]*\)$/u, '')), seIncarca: Boolean(banda?.querySelector('.animate-spin')) }
    })
  }

  /** Ține pe loc trimiterea fișierului spre aplicație, ca pe un disc încet, până la `lasaIncarcarea`. */
  tineIncarcarea() {
    return this.p.js(() => {
      const adevarat = window.fetch
      let lasa
      const liber = new Promise(gata => { lasa = gata })
      window.__incarcare = { tinute: 0, lasa: () => { window.fetch = adevarat; lasa() } }
      window.fetch = async (...cerere) => {
        const cale = String(cerere[0]?.url ?? cerere[0]), metoda = cerere[1]?.method ?? cerere[0]?.method
        if (metoda === 'POST' && /\/chat-attachments(?:\?|$)/u.test(cale)) { window.__incarcare.tinute += 1; await liber }
        return adevarat.apply(window, cerere)
      }
    })
  }
  incarcareTinuta() { return this.p.js(() => window.__incarcare?.tinute > 0) }
  lasaIncarcarea() { return this.p.js(() => { window.__incarcare?.lasa(); delete window.__incarcare }) }

  peEcran(text) { return this.p.js(text => document.body.innerText.includes(text), text) }
  raspunsuri() { return this.p.js(() => [...document.querySelectorAll('[data-testid=studio-chat-message-assistant]')].map(m => m.innerText.trim())) }
  asteaptaRaspuns(text, termen = 45_000) { return this.p.asteapta(async () => (await this.raspunsuri()).some(raspuns => raspuns.includes(text)), `răspunsul „${text}”`, termen) }
  /** Primul mesaj ajuns la agent care conține `cod`, după momentul dat. */
  asteaptaMesaj(cod, termen = 45_000, dupa = 0) { return this.p.asteapta(() => this.aplicatie.jurnal().find(rand => rand.fel === 'mesaj' && rand.t > dupa && rand.text.includes(cod)), `mesajul ${cod} la agent`, termen, 50) }
}
