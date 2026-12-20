// P03: poarta numără salturile Trimite și Stop și respinge un salt nou peste plafon.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { corpFunctie, LISTA, plafoaneRidicate, verificaTot, verificaTraseu } from '../../scripts/disciplina/salturi-trimite-stop.mjs'

const repo = fileURLToPath(new URL('../..', import.meta.url))
const lista = JSON.parse(readFileSync(LISTA, 'utf8'))
const reale = cale => { try { return readFileSync(repo + cale, 'utf8') } catch { return undefined } }
const cu = (fisier, schimba) => cale => {
  const text = reale(cale)
  if (cale !== fisier) return text
  const dupa = schimba(text)
  assert.notEqual(dupa, text, `mutația din ${fisier} nu a schimbat nimic`)
  return dupa
}
const START = 'desktop/native/rust/codevalanche-agent-runtime/src/http/runs/start.rs'
const CANCEL = 'desktop/native/rust/codevalanche-agent-runtime/src/runtime/cancellation.rs'

test('traseele de azi sunt legate pas cu pas și stau sub plafon', () => {
  const r = verificaTot(lista, reale)
  assert.deepEqual(r.trimite.opriri, [])
  assert.deepEqual(r.stop.opriri, [])
  assert.equal(r.trimite.salturi, lista.trasee.trimite.plafon)
  assert.equal(r.stop.salturi, lista.trasee.stop.plafon)
})

test('un salt nou pus la mijlocul traseului Trimite rupe lanțul', () => {
  const citeste = cu(START, t => t.replace('self.runtime.execute_cycle(', 'self.runtime.execute_cycle_wrapped('))
  const { opriri } = verificaTraseu('trimite', lista.trasee.trimite, citeste)
  assert.ok(opriri.some(o => o.includes('nu mai cheamă direct „self.runtime.execute_cycle(”')), opriri.join('\n'))
})

test('un salt nou pe Stop, scris în listă, trece de plafon', () => {
  const pasi = [...lista.trasee.stop.pasi]
  pasi.splice(17, 0, { fisier: CANCEL, functie: 'cancel_at_press', cheama: 'actor.stop_with_trace(' })
  const { salturi, opriri } = verificaTraseu('stop', { ...lista.trasee.stop, pasi }, reale)
  assert.equal(salturi, lista.trasee.stop.plafon + 1)
  assert.ok(opriri.some(o => o === `OPRIT stop: ${salturi} salturi, plafonul e ${lista.trasee.stop.plafon}`), opriri.join('\n'))
})

test('P03 S6: portul startExternalRun e legat direct de clientul Studio; o închidere pusă la mijloc oprește poarta', () => {
  const DRAFT = 'app/studio/_components/containers/agentChatDesktopProtocolDraftActions.ts'
  const citeste = cu(DRAFT, t => t.replace('startExternalRun: startCodevalancheAgentStudioExternalRun,', 'startExternalRun: (runInput) => startCodevalancheAgentStudioExternalRun(runInput),'))
  const { opriri } = verificaTraseu('trimite', lista.trasee.trimite, citeste)
  assert.ok(opriri.some(o => o.includes('portul din runAgentChatDesktopProtocolLifecycle nu mai e legat direct')), opriri.join(' | '))
})

test('o funcție de pe traseu redenumită sau mutată oprește poarta', () => {
  const citeste = cu(CANCEL, t => t.replace(/fn cancel_at_press\b/u, 'fn cancel_at_press_moved'))
  const { opriri } = verificaTraseu('stop', lista.trasee.stop, citeste)
  assert.ok(opriri.some(o => o.includes('funcția cancel_at_press nu mai e')), opriri.join('\n'))
})

test('un apel care nu numește pasul următor cere „prin”', () => {
  const traseu = { tinta: 6, plafon: 9, pasi: [
    { fisier: START, functie: 'admit_send_stream', cheama: 'self.start(' },
    { fisier: START, functie: 'attach_delivery', cheama: 'self.runtime.attach_send_facts(' },
  ] }
  assert.ok(verificaTraseu('x', traseu, reale).opriri.some(o => o.includes('nu numește pasul următor attach_delivery')))
})

test('plafonul și ținta pot doar să scadă; ținta treptei 3 se poate cere cu --tinta', () => {
  const ridicat = structuredClone(lista)
  ridicat.trasee.stop.plafon += 1
  assert.deepEqual(plafoaneRidicate(ridicat, lista), [`OPRIT stop: plafonul a crescut de la ${lista.trasee.stop.plafon} la ${lista.trasee.stop.plafon + 1}`])
  const scos = structuredClone(lista)
  delete scos.trasee.trimite
  assert.deepEqual(plafoaneRidicate(scos, lista), ['OPRIT trimite: traseul a fost scos din listă'])
  assert.deepEqual(plafoaneRidicate(lista, lista), [])
  assert.equal(lista.trasee.trimite.tinta, 8)
  assert.equal(lista.trasee.stop.tinta, 6)
  const cuTinta = verificaTot(lista, reale, { tinta: true })
  assert.equal(cuTinta.trimite.opriri.some(o => o.includes('ținta treptei 3 e 8')), cuTinta.trimite.salturi > 8)
})

test('corpul funcției: interiorul numit cu „>” și declarațiile de trăsătură fără corp sunt sărite', () => {
  const ts = 'function a() { const b = () => { x() }; return b }\nconst c = { b: () => { y() } }\n'
  assert.match(corpFunctie(ts, 'f.ts', 'a>b'), /x\(\)/u)
  assert.match(corpFunctie(ts, 'f.ts', 'c>b') ?? corpFunctie(ts, 'f.ts', 'b'), /x\(\)|y\(\)/u)
  const rs = 'trait T { fn start(&self) -> u8; }\nimpl T for S { fn start(&self) -> u8 { go(); 1 } }\n'
  assert.match(corpFunctie(rs, 'f.rs', 'start'), /go\(\)/u)
})
