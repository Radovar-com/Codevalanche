// Atelierul examenului: gesturile omului (scrie, trimite, Stop) și ce vede el după (bule, răspuns, fir în repaus),
// plus ce găsește în folderul proiectului. Nimic nu se citește din jurnalul agentului: nota se dă pe ecran și pe disc.
import { expect } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { StachetaApp } from '../stacheta/aplicatie.ts'
import { api, composerInput, enterGuest, ids, openConversation, ownedPath, selectHarness, selectPermission, type BaselineProject, type Harness } from '../lib/user-journeys.ts'
import { TEXT_OPRIRE } from '../lib/adevar-verdict.ts'

export type Verificare = { ce: string; martor: 'ecran' | 'proiect'; ok: boolean; vazut: string }

const scurt = (text: string, max = 160) => text.replace(/\s+/gu, ' ').trim().slice(0, max)

export class Atelier {
  readonly verificari: Verificare[] = []
  readonly stamp = Date.now().toString(36) + 'x'
  w!: BaselineProject
  dir = ''
  constructor(readonly app: StachetaApp, readonly agent: Harness, readonly id: string) {}

  /** Codul pe care agentul îl pune în răspuns, ca omul (și examenul) să găsească răspunsul acelei cereri. */
  cod(sufix = 'OK') { return `${this.id}-${sufix}-${this.stamp}` }

  // ---- pregătirea: un proiect cu fișierele lui, deschis pe o conversație nouă -------------------------------
  git(...args: string[]) { return execFileSync('git', ['-c', 'user.name=Examen', '-c', 'user.email=examen@local', ...args], { cwd: this.dir, encoding: 'utf8' }).trim() }
  /** Ca `git`, dar un cod de ieșire diferit de zero nu oprește pregătirea (un merge care lasă conflict). */
  gitPoatePica(...args: string[]) { try { return this.git(...args) } catch (cause) { return String((cause as { stdout?: string }).stdout ?? '') } }

  async proiect(fisiere: Record<string, string>, pregatesteGit?: (a: Atelier) => void, { selecteazaAgentul = true } = {}) {
    await enterGuest(this.app)
    this.dir = path.join(path.resolve(this.app.profileRoot, 'live/projects'), `examen-${this.id.toLowerCase()}-${this.stamp}`)
    mkdirSync(this.dir, { recursive: true })
    for (const [rel, text] of Object.entries(fisiere)) this.scrie(rel, text)
    this.git('init', '-q', '-b', 'main')
    this.git('add', '-A')
    this.git('commit', '-q', '-m', 'start')
    pregatesteGit?.(this)
    await ownedPath(this.app, this.dir)
    const workspace = (await api(this.app, '/api/codevalanche/workspaces', 'POST', {
      name: `Examen ${this.id} ${this.stamp}`, rootDir: this.dir, startRequestId: `csr_examen_${this.id}_${this.stamp}`, templateId: 'general_code_project', fidelityMode: 'close', primarySource: 'src_prompt', brief: '',
    })).workspace
    const route = '/api/codevalanche/workspaces/' + encodeURIComponent(workspace.id)
    const conversationId = (await api(this.app, route + '/conversations', 'POST', { title: `Examen ${this.id}` })).conversation.id as string
    this.w = { id: workspace.id as string, name: workspace.name, rootDir: this.dir, conversationId, key: this.id } as unknown as BaselineProject
    await this.deschide(selecteazaAgentul)
  }

  /** Deschide conversația examenului și alege agentul cu acces complet, ca omul care se apucă de lucru. */
  /** O conversație nouă în același proiect, deschisă cu agentul ales (când cea veche a rămas agățată). */
  async conversatieNoua() {
    const route = '/api/codevalanche/workspaces/' + encodeURIComponent(this.w.id)
    const conversationId = (await api(this.app, route + '/conversations', 'POST', { title: `Examen ${this.id} ${Date.now().toString(36)}` })).conversation.id as string
    this.w = { ...this.w, conversationId }
    await this.deschide()
  }

  async deschide(selecteazaAgentul = true) {
    await openConversation(this.app, this.w)
    if (selecteazaAgentul) await this.alegeAgentul()
  }

  /**
   * Agentul și accesul complet, din căsuță. Pe un profil proaspăt, în căsuța unei sarcini noi, lista de permisiuni
   * mai arată o clipă opțiunile agentului dinainte (27 nov, E27: clicul pe „Bypass permissions” a expirat). Omul ar
   * închide lista și ar deschide-o iar; la fel și examenul, de cel mult trei ori.
   */
  async alegeAgentul() {
    try { await selectHarness(this.app, this.agent) } catch (cause) {
      // 1.1.77.4: pe un profil nou selectorul se deschide pe alt furnizor (Codex), iar modelul lui Claude nu e în
      // lista de pe ecran. Omul l-ar căuta după nume; la fel și aici, fără să atingem altceva din selector.
      const cauta = this.app.page.getByPlaceholder(/Search models|Caută modele/iu).first()
      if (!(await cauta.isVisible().catch(() => false))) throw cause
      await cauta.fill(this.agent === 'codex' ? 'gpt' : 'haiku')
      const optiune = this.app.page.locator('[data-testid^="codevalanche-model-picker-option-"]').filter({ hasText: this.agent === 'codex' ? /gpt/iu : /haiku/iu }).first()
      await expect(optiune, 'modelul agentului apare la căutare').toBeVisible({ timeout: 15_000 })
      await optiune.click()
      await expect(this.app.page.getByTestId(ids.modelMenu)).not.toBeVisible()
    }
    for (let incercare = 1; ; incercare++) {
      try { await selectPermission(this.app, this.agent, 'full'); return }
      catch (cause) {
        if (incercare === 3) throw cause
        await this.app.page.keyboard.press('Escape').catch(() => undefined)
        await this.app.page.waitForTimeout(1500)
      }
    }
  }

  // ---- gesturile omului ----------------------------------------------------------------------------------
  /** Scrie în căsuță și apasă Send. Nu așteaptă nimic: omul vede ce urmează pe ecran. */
  async trimite(text: string) {
    await composerInput(this.app).fill(text)
    await this.app.page.getByTestId(ids.send).first().click()
  }

  /** Așteaptă ce așteaptă și omul: un răspuns al agentului care poartă codul cererii, cu firul în repaus. */
  async raspuns(cod: string, timeoutMs = 240_000) {
    let text = ''
    await expect.poll(async () => {
      const raspunsuri = await this.raspunsuri()
      text = raspunsuri.find(body => body.includes(cod)) ?? ''
      return text !== '' && !(await this.stopVizibil())
    }, { timeout: timeoutMs, intervals: [500, 1000] }).toBe(true).catch(() => undefined)
    return text
  }

  async stopVizibil() { return (await this.app.page.getByTestId(ids.stop).filter({ visible: true }).count()) > 0 }
  async apasaStop() { await this.app.page.getByTestId(ids.stop).filter({ visible: true }).first().click() }
  /** Firul e în repaus: fără Stop, cu căsuța liberă. */
  async inRepaus(timeoutMs = 60_000) {
    await expect.poll(async () => !(await this.stopVizibil()), { timeout: timeoutMs, intervals: [250, 500] }).toBe(true).catch(() => undefined)
    return !(await this.stopVizibil())
  }

  async raspunsuri() { return this.app.page.getByTestId(ids.assistantBody).filter({ visible: true }).allInnerTexts() }
  async bule(text: string) { return this.app.page.getByTestId(ids.userMessage).filter({ visible: true }).filter({ hasText: text }).count() }
  async opritPeEcran() { return (await this.app.page.getByText(TEXT_OPRIRE).filter({ visible: true }).count()) > 0 }
  async casuta() { return composerInput(this.app).inputValue().catch(() => '') }

  // ---- ce găsește omul în folderul proiectului ---------------------------------------------------------------
  cale(rel: string) { return path.join(this.dir, rel) }
  scrie(rel: string, text: string) { mkdirSync(path.dirname(this.cale(rel)), { recursive: true }); writeFileSync(this.cale(rel), text) }
  /** Textul fișierului, fără semnul pus de PowerShell la început și cu rânduri simple; `null` dacă lipsește. */
  citeste(rel: string) { return existsSync(this.cale(rel)) ? readFileSync(this.cale(rel), 'utf8').replace(/^﻿/u, '').replace(/\r\n/gu, '\n') : null }
  linii(rel: string) { return (this.citeste(rel) ?? '').split('\n').map(line => line.trim()).filter(Boolean) }
  /** Rulează node în proiect; întoarce codul de ieșire și ce a scris. */
  node(...args: string[]) {
    try { return { cod: 0, iesire: execFileSync(process.execPath, args, { cwd: this.dir, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }) } }
    catch (cause) { const e = cause as { status?: number; stdout?: string; stderr?: string }; return { cod: e.status ?? 1, iesire: `${e.stdout ?? ''}${e.stderr ?? ''}` } }
  }

  // ---- nota ----------------------------------------------------------------------------------------------
  vede(ce: string, ok: boolean, vazut: unknown = '') { this.verificari.push({ ce, martor: 'ecran', ok, vazut: scurt(String(vazut)) }) }
  gaseste(ce: string, ok: boolean, vazut: unknown = '') { this.verificari.push({ ce, martor: 'proiect', ok, vazut: scurt(String(vazut)) }) }

  /** Cele trei lucruri pe care omul le vede după orice cerere dusă la capăt. */
  async vedeCerereaDusaLaCapat(cerere: string, cod: string, raspuns: string) {
    this.vede('mesajul tău apare o singură dată', (await this.bule(cerere.slice(0, 60))) === 1, `${await this.bule(cerere.slice(0, 60))} bule`)
    this.vede('răspunsul agentului e pe ecran', raspuns.includes(cod), raspuns ? scurt(raspuns, 120) : 'niciun răspuns cu codul cererii')
    this.vede('conversația e în repaus, căsuța e goală', !(await this.stopVizibil()) && (await this.casuta()).trim() === '', `Stop ${await this.stopVizibil() ? 'vizibil' : 'ascuns'}, căsuța „${scurt(await this.casuta(), 40)}”`)
  }

  /** O cerere obișnuită cap-coadă: trimiți, aștepți răspunsul, vezi că s-a dus la capăt. */
  async cere(text: string, sufix = 'OK') {
    const cod = this.cod(sufix)
    const cerere = `${text} When you are done, tell me in one short sentence and include the code ${cod} so I can find your answer.`
    await this.trimite(cerere)
    const raspuns = await this.raspuns(cod)
    await this.vedeCerereaDusaLaCapat(cerere, cod, raspuns)
    return raspuns
  }
}

/** Scriptul care scrie câte un rând pe secundă: munca lungă pe care omul o oprește sau peste care pune la coadă. */
export const scriptTicuri = (fisier: string, secunde: number) => [
  'const fs = require("node:fs");',
  'const path = require("node:path");',
  `const target = path.join(__dirname, ${JSON.stringify(fisier)});`,
  'let count = 0;',
  'const tick = setInterval(() => {',
  '  fs.appendFileSync(target, String(++count) + "\\n");',
  `  if (count === ${secunde}) clearInterval(tick);`,
  '}, 1000);',
].join('\n')
