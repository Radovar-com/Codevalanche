// Examenul agenților, rulat prin aplicația instalată (aceeași pornire ca drumurile: teste/stacheta/aplicatie.ts).
// Un test pe sarcină. Testul trece doar dacă omul vede și găsește tot ce trebuia; foaia de note o scrie scor.mjs.
//   EXAMEN_AGENT=claude-code|codex   agentul examinat (implicit Claude)
//   EXAMEN_SARCINI=E01,E07           doar unele sarcini
//   EXAMEN_GITHUB=1                  rulează și sarcina care deschide un PR adevărat pe depozitul de probă
import { test } from '@playwright/test'
import { getEnvironment } from '../../lib/config/environment.ts'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import type { Harness } from '../lib/user-journeys.ts'
import { pas } from '../drumuri/pas.ts'
import { Atelier } from './atelier.ts'
import { SARCINI } from './sarcini.ts'

const mediu = getEnvironment()
const agent = (mediu.EXAMEN_AGENT === 'codex' ? 'codex' : 'claude-code') satisfies Harness
const numeAgent = agent === 'codex' ? 'Codex' : 'Claude'
const alese = new Set((mediu.EXAMEN_SARCINI ?? '').split(',').map(id => id.trim().toUpperCase()).filter(Boolean))

const cerute = SARCINI.filter(sarcina => !alese.size || alese.has(sarcina.id))
// Sarcinile care au nevoie de ceva din afara calculatorului nu devin teste decât la cerere. Nu sunt sărite:
// nu există ca test. Foaia de note le arată „nerulată”, din nota pe care o lasă fiecare sarcină rulată.
const nerulate = cerute.filter(sarcina => sarcina.cere === 'github' && mediu.EXAMEN_GITHUB !== '1')
  .map(sarcina => ({ id: sarcina.id, categorie: sarcina.categorie, titlu: sarcina.titlu, agent: numeAgent, nerulat: 'cere un PR adevărat pe GitHub; rulează cu EXAMEN_GITHUB=1', verificari: [] }))

for (const sarcina of cerute) {
  if (nerulate.some(row => row.id === sarcina.id)) continue
  test(`${sarcina.id} ${sarcina.categorie}: ${sarcina.titlu} (${numeAgent})`, async ({}, info) => {
    test.setTimeout(20 * 60_000)
    const baza = { id: sarcina.id, categorie: sarcina.categorie, titlu: sarcina.titlu, agent: numeAgent }
    if (nerulate.length) info.annotations.push({ type: 'examen-nerulate', description: JSON.stringify(nerulate) })
    const app = await StachetaApp.launch()
    const atelier = new Atelier(app, agent, sarcina.id)
    const start = Date.now()
    let oprit: string | null = null
    try {
      await pas(info, app, sarcina.titlu, 'Vezi rezultatul pe ecran și îl găsești în proiect', () => sarcina.ruleaza(atelier)).catch(cause => {
        // O sarcină care se împiedică pe drum e o sarcină picată, cu motivul scris; nota se dă pe ce s-a apucat să se vadă.
        oprit = String(cause instanceof Error ? cause.message : cause).replace(/\u001b\[[0-9;]*m/gu, '').split('\n')[0]!.slice(0, 300)
      })
    } finally {
      await app.stop().catch(() => undefined)
    }
    const verificari = atelier.verificari
    const ok = oprit === null && verificari.length > 0 && verificari.every(v => v.ok)
    info.annotations.push({ type: 'examen', description: JSON.stringify({ ...baza, ok, oprit, durataS: Math.round((Date.now() - start) / 1000), verificari }) })
    if (!ok) throw new Error(oprit ?? verificari.filter(v => !v.ok).map(v => `${v.martor}: ${v.ce} (${v.vazut})`).join(' · '))
  })
}
