// Viteza aplicației noi față de cea dinainte, pe același calculator, în același sfert de oră și cu aceleași modele false.
// Rundele merg în perechi, când una întâi, când cealaltă, ca un calculator ocupat o clipă să le încetinească pe amândouă.
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'

import { Drum, OPRESTE } from './drum.mjs'
import { panaCand } from './panacand.mjs'

/** `prag`: sub atât, diferența nu se simte și nu se socotește, oricât de mare ar fi în procente. */
export const MASURI = [
  { id: 'pornire', nume: 'pornirea până se poate lucra', um: 'ms', prag: 400 },
  { id: 'aratat', nume: 'Trimite, până apare mesajul', um: 'ms', prag: 50 },
  { id: 'primul', nume: 'primul mesaj, până la agent', um: 'ms', prag: 150 },
  { id: 'urmatorul', nume: 'următoarele mesaje, până la agent', um: 'ms', prag: 80 },
  { id: 'raspuns', nume: 'cuvintele agentului, până pe ecran', um: 'ms', prag: 120 },
  { id: 'oprire', nume: 'Stop, până se oprește agentul', um: 'ms', prag: 80 },
  { id: 'repaus', nume: 'procesorul în repaus', um: '%', prag: 2 },
  { id: 'lucru', nume: 'procesorul cât lucrează agentul', um: '%', prag: 6 },
  { id: 'memorie', nume: 'memoria', um: 'MB', prag: 60 },
]
const TOLERANTA = 0.2
const PERECHI = 3, PERECHI_LA_INDOIALA = 5
const CITIRI_DE_PROCESOR = 5

/** Un punct care nu a apucat să măsoare nu e nici verde, nici defect: proba se reia. Oprește instalatorul la fel. */
export const nemasurat = spus => Object.assign(new Error(spus), { nemasurat: true })

const mijlocul = valori => { const s = valori.toSorted((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }

/**
 * Încetinirea e adevărată numai dacă mijlocul a crescut cu peste o cincime și peste prag, iar creșterea se vede
 * în aproape fiecare pereche: o singură rundă proastă nu oprește un instalator, iar una bună nu ascunde un defect.
 */
export function comparaViteza(perechi) {
  // O cifră lipsă nu e „mai mare” decât nimic, deci fără verificarea aceasta ar ieși bună.
  const lipsesc = MASURI.filter(({ id }) => !perechi.length || perechi.some(pereche => [pereche.noua, pereche.dinainte].some(runda => !Number.isFinite(runda?.[id]))))
  if (lipsesc.length) throw nemasurat(`nu s-a putut măsura: ${lipsesc.map(({ nume }) => nume).join(', ')}`)
  return MASURI.map(masura => {
    const noi = perechi.map(pereche => pereche.noua[masura.id]), vechi = perechi.map(pereche => pereche.dinainte[masura.id])
    const acum = mijlocul(noi), inainte = mijlocul(vechi)
    const ingaduit = Math.max(inainte * TOLERANTA, masura.prag)
    const pePereche = noi.filter((valoare, i) => valoare - vechi[i] > ingaduit / 2).length
    const crescut = acum - inainte > ingaduit, sigur = pePereche >= Math.ceil(perechi.length * 0.8)
    return { ...masura, acum: Math.round(acum * 10) / 10, inainte: Math.round(inainte * 10) / 10, stare: !crescut ? 'bine' : sigur ? 'lent' : 'neclar' }
  })
}

const maiMult = ({ nume, um, acum, inainte }) => `${nume}: ${inainte} → ${acum} ${um}`

/** Procesorul (ms) și memoria (MB) ale aplicației și ale tuturor proceselor pornite de ea. */
function consum(radacina) {
  const procese = process.platform === 'win32' ? proceseWindows() : proceseLinux()
  const ale = new Set([radacina])
  for (let crescut = true; crescut;) { crescut = false; for (const p of procese) if (ale.has(p.parinte) && !ale.has(p.pid)) { ale.add(p.pid); crescut = true } }
  const pastrate = procese.filter(p => ale.has(p.pid))
  if (!pastrate.length) throw new Error('procesele aplicației nu se văd')
  return { procesor: pastrate.reduce((suma, p) => suma + p.procesor, 0), memorie: () => pastrate.reduce((suma, p) => suma + p.memorie(), 0) }
}

function proceseLinux() {
  const tact = 10 // ms pe tact: CLK_TCK e 100 pe orice Linux x86_64
  return readdirSync('/proc').filter(nume => /^\d+$/u.test(nume)).flatMap(pid => {
    try {
      const campuri = readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /su, '').split(' ')
      // PSS: paginile împărțite între ferestre se numără o singură dată.
      const memorie = () => { try { return Number(/^Pss:\s+(\d+)/mu.exec(readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'))?.[1] ?? 0) / 1024 } catch { return 0 } }
      return [{ pid: Number(pid), parinte: Number(campuri[1]), procesor: (Number(campuri[11]) + Number(campuri[12])) * tact, memorie }]
    } catch { return [] }
  })
}

function proceseWindows() {
  const lista = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,KernelModeTime,UserModeTime,PrivatePageCount | ConvertTo-Json -Compress'], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 << 20 }))
  return lista.map(p => ({ pid: p.ProcessId, parinte: p.ParentProcessId, procesor: (Number(p.KernelModeTime) + Number(p.UserModeTime)) / 10_000, memorie: () => Number(p.PrivatePageCount) / 1024 / 1024 }))
}

/** Ceasul e în pagină: pornește la apăsare și se oprește la primul cadru desenat după schimbare. */
const pornesteCeasul = (d, cod) => d.p.js((cod, opreste) => {
  const ceas = window.__ceas = {}
  addEventListener('keydown', tasta => { if (tasta.key === 'Enter') ceas.trimis ??= Date.now() }, { capture: true })
  addEventListener('pointerdown', apasat => { if (apasat.target.closest?.(opreste)) ceas.apasat ??= Date.now() }, { capture: true })
  const arata = (ce, conditie) => { if (!(ce in ceas) && conditie()) { ceas[ce] = null; requestAnimationFrame(() => { ceas[ce] = Date.now() }) } }
  const are = cine => [...document.querySelectorAll(`[data-testid=studio-chat-message-${cine}]`)].slice(-2).some(mesaj => mesaj.textContent.includes(cod))
  const paznic = new MutationObserver(() => {
    if (window.__ceas !== ceas) return paznic.disconnect()
    if (!ceas.trimis) return
    arata('aratat', () => are('user'))
    arata('raspuns', () => are('assistant'))
  })
  paznic.observe(document.body, { childList: true, subtree: true, characterData: true })
}, cod, OPRESTE)
const ceasul = (d, ce) => d.p.asteapta(() => d.p.js(ce => window.__ceas?.[ce] ?? null, ce), `ceasul „${ce}”`, 30_000, 50)

/** Mijlocul mai multor citiri la rând: o muncă de o clipă a aplicației nu strică cifra. */
async function procesorul(aplicatie) {
  let inainte = { ...consum(aplicatie.pid), la: performance.now() }
  const citiri = []
  await panaCand(() => {
    const acum = { ...consum(aplicatie.pid), la: performance.now() }
    if (acum.la - inainte.la > 500) { citiri.push(Math.max(0, (acum.procesor - inainte.procesor) / (acum.la - inainte.la) * 100)); inainte = acum }
    return citiri.length >= CITIRI_DE_PROCESOR
  }, 30_000, 1000)
  return mijlocul(citiri)
}

/** O rundă: pornire, cinci mesaje, repaus, un agent care lucrează, Stop, închidere. */
async function runda({ aplicatie, exe, proiect }, numar) {
  const d = new Drum(aplicatie, null), masurat = {}
  const la = Date.now()
  await aplicatie.porneste(exe, 50)
  await d.p.asteapta(() => d.p.loc('[data-testid=project-tab-app-menu]'), 'aplicația gata de lucru', 60_000, 50)
  masurat.pornire = Date.now() - la
  await d.conversatie(proiect, `Viteza ${numar}`)
  await d.asteaptaModelulAles('Haiku 4.5')

  const aratat = [], raspuns = [], urmatorul = []
  for (let i = 1; i <= 5; i += 1) {
    const cod = `V${'ABCDEFGH'[numar]}-${i}`
    await pornesteCeasul(d, cod)
    await d.trimite(`salut ${cod}`)
    const ajuns = await d.asteaptaMesaj(cod), trimis = await ceasul(d, 'trimis')
    aratat.push(await ceasul(d, 'aratat') - trimis)
    raspuns.push(await ceasul(d, 'raspuns') - ajuns.t)
    if (i === 1) masurat.primul = ajuns.t - trimis; else urmatorul.push(ajuns.t - trimis)
    await d.p.asteapta(async () => !(await d.p.loc(OPRESTE)), 'sfârșitul turei', 30_000)
  }
  Object.assign(masurat, { aratat: mijlocul(aratat), raspuns: mijlocul(raspuns), urmatorul: mijlocul(urmatorul) })

  masurat.repaus = await procesorul(aplicatie)
  masurat.memorie = consum(aplicatie.pid).memorie()
  await pornesteCeasul(d, `VITEZA${numar}`)
  await d.trimite(`LUCREAZA VITEZA${numar}`)
  await d.asteaptaRaspuns(`Lucrez la VITEZA${numar}`)
  masurat.lucru = await procesorul(aplicatie)
  await d.p.clic(OPRESTE)
  const apasat = await ceasul(d, 'apasat')
  masurat.oprire = (await d.p.asteapta(() => aplicatie.jurnal().find(rand => rand.fel === 'oprire' && rand.t >= apasat), 'oprirea ajunsă la agent', 20_000, 50)).t - apasat
  await aplicatie.opreste()
  return masurat
}

/** Fiecare aplicație are profilul ei, pregătit o singură dată, cu aceeași lucrare în el. */
async function pregateste(profilNou, nume, exe) {
  const aplicatie = await profilNou(`viteza-${nume}`), d = new Drum(aplicatie, null)
  await aplicatie.porneste(exe)
  await d.intraCaGuest()
  await d.opresteMascota()
  const proiect = await d.proiect('viteza')
  await d.conversatie(proiect, 'Pregatire')
  await d.alege('Haiku 4.5')
  await d.trimite('salut GATA-1')
  await d.asteaptaRaspuns('Am primit GATA-1')
  await aplicatie.opreste()
  return { aplicatie, exe, proiect }
}

export async function viteza(d, { exe, precedenta, profilNou, noteaza, pastreaza }) {
  await d.aplicatie.opreste()
  let acum = null
  const parti = { noua: await pregateste(profilNou, 'noua', exe), dinainte: await pregateste(profilNou, 'dinainte', precedenta) }
  try {
    const perechi = []
    let randuri
    do {
      const pereche = {}
      for (const care of perechi.length % 2 ? ['noua', 'dinainte'] : ['dinainte', 'noua']) { acum = care; pereche[care] = await runda(parti[care], perechi.length); acum = null }
      perechi.push(pereche)
      randuri = comparaViteza(perechi)
    // O încetinire, sigură sau nu, se mai măsoară înainte să hotărască ceva.
    } while (perechi.length < PERECHI || (perechi.length < PERECHI_LA_INDOIALA && randuri.some(rand => rand.stare !== 'bine')))
    noteaza({ perechi: perechi.length, masuri: randuri, runde: perechi })
    for (const rand of randuri) console.log(`       ${{ lent: 'MAI LENT', neclar: 'neclar  ', bine: 'bine    ' }[rand.stare]} ${maiMult(rand)}`)
    const lente = randuri.filter(rand => rand.stare === 'lent'), neclare = randuri.filter(rand => rand.stare === 'neclar')
    if (lente.length) throw new Error(`mai lent decât versiunea dinainte: ${lente.map(maiMult).join('; ')}`)
    return `${neclare.length ? `de urmărit, a oscilat prea mult ca să fie sigur: ${neclare.map(maiMult).join('; ')}. ` : ''}Toate cifrele: ${randuri.map(maiMult).join('; ')}`
  } catch (cauza) {
    if (!acum) throw cauza
    await pastreaza(parti[acum].aplicatie, `viteza-${acum}`)
    // O cădere a versiunii dinainte nu spune nimic despre cea nouă; fără ea nu există cu ce compara.
    if (acum === 'dinainte') throw nemasurat(`versiunea dinainte nu a dus măsurătoarea până la capăt: ${cauza.message}`)
    throw cauza
  } finally { for (const { aplicatie } of Object.values(parti)) await aplicatie.inchide() }
}
