// P13 T4 (execuție 36, worker E): pe copia despachetată a instalatorului, cu un profil de probă nou, numără procesele
// aplicației după ieșire (închiderea ferestrei) și după cădere (procesul aplicației ucis, ca un „End task”).
// Arborele se citește cât aplicația e pornită și liniștită; după ieșire, orice proces din el încă viu (același PID și
// aceeași oră de pornire) e un supraviețuitor. Ținta: zero. Stop și închiderea filei cer o tură de agent: sunt
// acoperite de testele Rust `p13_four_exits` / `p13_owned_descendants`, nu de proba asta.
import { expect, test } from '@playwright/test'
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { getEnvironment } from '../../lib/config/environment.ts'
import { StachetaApp } from '../stacheta/aplicatie.ts'
import { enterGuest } from '../lib/user-journeys.ts'

type Proces = { pid: number; ppid: number; nume: string; start: string }
const out = getEnvironment().STACHETA_REZULTATE ?? path.join(import.meta.dirname, '.rezultate')
mkdirSync(out, { recursive: true })

export function procese(): Proces[] {
  const script = "Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ p = $_.ProcessId; q = $_.ParentProcessId; n = $_.Name; s = if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc().ToString() } else { '' } } } | ConvertTo-Json -Compress"
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 << 20 })
  if (r.status !== 0) throw new Error('Lista proceselor nu s-a putut citi: ' + r.stderr)
  return (JSON.parse(r.stdout) as { p: number; q: number; n: string; s: string }[]).map(x => ({ pid: x.p, ppid: x.q, nume: x.n, start: x.s }))
}

export function arbore(radacina: number, toate = procese()): Proces[] {
  const ales = new Set([radacina])
  for (let schimbat = true; schimbat;) {
    schimbat = false
    for (const p of toate) if (!ales.has(p.pid) && ales.has(p.ppid) && p.pid !== p.ppid) { ales.add(p.pid); schimbat = true }
  }
  return toate.filter(p => ales.has(p.pid))
}

const cheie = (p: Proces) => p.pid + '@' + p.start

/** Arborele după ce nu mai crește 5 s (cel mult 90 s): motorul, sidecar-ul, gazdele native au pornit. */
async function arboreLinistit(pid: number) {
  let ultim = arbore(pid), stabilDin = Date.now()
  await expect.poll(() => {
    const acum = arbore(pid)
    if (acum.map(cheie).sort().join() !== ultim.map(cheie).sort().join()) { ultim = acum; stabilDin = Date.now() }
    return Date.now() - stabilDin >= 5_000
  }, { intervals: [1_000], timeout: 90_000 }).toBe(true).catch(() => {})
  return ultim
}

async function supravietuitori(inainte: Proces[], ms: number) {
  let vii: Proces[] = inainte
  await expect.poll(() => {
    const acum = new Set(procese().map(cheie))
    vii = inainte.filter(p => acum.has(cheie(p)))
    return vii.length
  }, { intervals: [1_000], timeout: ms }).toBe(0).catch(() => {})
  return vii
}

for (const iesire of ['iesire', 'cadere'] as const) test(`P13 · procesele după ${iesire}`, async () => {
  const app = await StachetaApp.launch()
  const pid = app.pid
  // Intrarea ca invitat pornește motorul și serverul Node, ca la un utilizator.
  await enterGuest(app)
  const inainte = await arboreLinistit(pid)
  const st = Date.now()
  if (iesire === 'iesire') await app.stop()
  else await app.omoara()
  const vii = await supravietuitori(inainte, 20_000)
  const rand = { iesire, procese: inainte.length, nume: inainte.map(p => p.nume).sort(), ramase: vii.length,
    ramaseNume: vii.map(p => `${p.nume} ${p.pid}`), secunde: Math.round((Date.now() - st) / 100) / 10 }
  appendFileSync(path.join(out, 'procese.jsonl'), JSON.stringify(rand) + '\n')
  // Curățenie: o probă roșie nu lasă procese în urmă pe PC (doar cele din arborele aplicației de probă, după PID și oră).
  for (const p of vii) {
    try { process.kill(p.pid) } catch (eroare) { console.warn(`${p.nume} ${p.pid} nu a putut fi oprit: ${(eroare as Error).message}`) }
  }
  expect(inainte.length, 'arborele aplicației').toBeGreaterThan(1)
  expect(rand.ramaseNume, `procese rămase după ${iesire}`).toEqual([])
})
