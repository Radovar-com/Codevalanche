// Punctele probei zilnice. Fiecare e o funcție care s-a stricat o dată într-o versiune ieșită la oameni.
// Un punct cade spunând ce a văzut. Când se poate, judecă ordinea întâmplărilor, nu secundele: pe un calculator
// ocupat ordinea rămâne aceeași. Termenele sunt plase pentru „nu mai vine deloc”.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { buildCodevalancheVoiceTurnPrompt } from '../../lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts'
import { CODEVALANCHE_VOICE_DESTINATIONS_CHANGED_EVENT } from '../../lib/codevalanche/voice/codevalancheVoiceTranscriptionContract.ts'
import { portLiber } from './aplicatie.mjs'
import { panaCand } from './panacand.mjs'
import { CASUTA, Drum, OPRESTE } from './drum.mjs'
import { nemasurat, viteza } from './viteza.mjs'

const cere = (adevarat, altfel) => { if (!adevarat) throw new Error(altfel) }
/** Un roșu recunoscut după ce s-a văzut pe ecran. Numele lui ajunge în chitanță; ce se face cu el hotărăște poarta. */
const defect = (nume, spus) => Object.assign(new Error(spus), { defect: nume })

/** Codex e modelul ales de aplicație pe un profil gol, deci punctele lui stau înaintea celor cu Claude. */
async function codexDupaSchimbareaInstructiunilor(d) {
  await d.conversatie(d.proiectul, 'Codex')
  await d.trimite('codex COD-1')
  await d.asteaptaRaspuns('RASPUNS-CODEX-1')
  const porniri = d.codex.porniri.length
  // Un mesaj vorbit după unul scris schimbă instrucțiunile conversației pornite.
  await d.lipeste(buildCodevalancheVoiceTurnPrompt('codex COD-2'))
  await d.p.tasta('Enter')
  await d.asteaptaRaspuns('RASPUNS-CODEX-2')
  const cerere = d.codex.cereri.find(una => una.ultimul.includes('COD-2'))
  cere(cerere, 'al doilea mesaj nu a ajuns la Codex')
  // Instrucțiunile noi vin cu mesajul, sau cer un Codex pornit din nou, care întreabă iar pe ce server lucrează contul.
  const vorbit = una => una.intreaga.includes('codevalanche_voice')
  cere(!vorbit(d.codex.cereri.find(una => una.ultimul.includes('COD-1'))), 'primul mesaj avea deja instrucțiunile vocii, deci punctul nu a probat schimbarea')
  cere(d.codex.porniri.length > porniri || vorbit(cerere), 'instrucțiunile noi nu au ajuns: Codex nu le-a primit cu mesajul și nici nu a fost pornit din nou')
  cere(cerere.mesaje.some(mesaj => mesaj.includes('COD-1')), 'Codex a pierdut mesajul dinainte')
  return 'mesajul de după schimbarea instrucțiunilor a ajuns, cu cel dinainte în conversație'
}

async function oprireCuText(d) {
  await d.conversatie(d.proiectul, 'Oprire')
  for (const [cod, gest] of [['STOP-1', 'Stop'], ['ESC-1', 'Esc']]) {
    const nume = cod.replace('-', '')
    await d.trimite(`LUCREAZA ${nume}`)
    await d.p.asteapta(() => d.peEcran(`Lucrez la ${nume}`), `agentul la lucru (${gest})`)
    // Cu cuvinte în căsuță butonul e Trimite, deci oprirea cu text se face din Esc; butonul Stop se probează gol.
    if (gest === 'Stop') await d.p.clic(OPRESTE); else { await d.scrie(`cuvinte ${cod}`); await d.p.tasta('Escape') }
    await d.p.asteapta(() => d.aplicatie.jurnal().some(rand => rand.fel === 'oprit' && rand.spus.includes(nume)), `${gest} să oprească agentul`, 15_000)
    await d.p.asteapta(async () => !(await d.p.loc(OPRESTE)), `butonul Stop să dispară după ${gest}`, 15_000)
    if (gest === 'Stop') continue
    cere((await d.scrisInCasuta()) === `cuvinte ${cod}`, `după ${gest} căsuța are „${await d.scrisInCasuta()}”, nu cuvintele scrise`)
    cere(!d.aplicatie.jurnal().some(rand => rand.fel === 'mesaj' && rand.text.includes(cod)), `${gest} a trimis cuvintele din căsuță`)
    await d.goleste()
  }
  return 'Stop oprește agentul; Esc îl oprește și cu text în căsuță, iar cuvintele rămân acolo'
}

const ajunse = (d, text) => d.aplicatie.jurnal().filter(rand => rand.fel === 'mesaj' && rand.text.includes(text))
const cuFisier = mesaj => /nota-proba|continut nota/u.test(mesaj.text) || mesaj.parti.some(parte => parte !== 'text')

async function agentLaLucruCuFisier(d, cod) {
  await d.conversatie(d.proiectul, `Fisier ${cod}`)
  await d.trimite(`LUCREAZA ${cod}`)
  await d.p.asteapta(() => d.peEcran(`Lucrez la ${cod}`), 'agentul la lucru')
}

async function plecatDinCasuta(d) {
  await d.p.asteapta(async () => !(await d.scrisInCasuta()) && !(await d.fisiere()).nume.length, 'mesajul cu fișier luat din căsuță', 15_000)
}

async function ajunsOData(d, cod, text) {
  d.aplicatie.comanda(`gata-${cod}`)
  const mesaj = await d.asteaptaMesaj(text)
  cere(cuFisier(mesaj), 'mesajul a ajuns fără fișierul lui')
  cere(mesaj.text.split(text).length === 2, 'cuvintele au ajuns de două ori în același mesaj')
  await d.asteaptaRaspuns(`Am primit ${text.split(' ').at(-1)}`)
  cere(!await panaCand(() => ajunse(d, text).length > 1, 1500), 'mesajul cu fișier a ajuns de două ori la agent')
}

async function fisierInLucru(d) {
  const text = 'citeste FIS-2'
  await agentLaLucruCuFisier(d, 'FIS1')
  await d.ataseaza('nota-proba.txt', 'continut nota FIS-2')
  await d.p.asteapta(async () => !(await d.fisiere()).seIncarca, 'fișierul încărcat', 15_000)
  await d.trimite(text)
  await plecatDinCasuta(d)
  await ajunsOData(d, 'FIS1', text)
  return 'mesajul trimis cât lucra agentul, cu fișierul încărcat, a ajuns o singură dată, cu fișierul lui'
}

/**
 * Enter cât fișierul încă se încarcă. Încărcarea e ținută pe loc de probă, altfel pe un calculator iute s-ar termina
 * înaintea tastei. Mesajul are voie să aștepte fișierul și să plece singur; dacă Enter se pierde, dar textul și fișierul
 * rămân întregi și pleacă la al doilea Enter, e defectul știut. Orice altceva e roșu.
 */
async function fisierDevreme(d) {
  const text = 'citeste FISD-2', nume = 'nota-proba.txt'
  await agentLaLucruCuFisier(d, 'FISD1')
  await d.scrie(text)
  await d.tineIncarcarea()
  try {
    await d.ataseaza(nume, 'continut nota FISD-2')
    const inainte = await d.p.asteapta(async () => { const una = await d.fisiere(); return una.seIncarca && await d.incarcareTinuta() ? una : null }, 'fișierul în curs de încărcare', 10_000).catch(() => null)
    if (!inainte) throw nemasurat('proba nu a putut ține încărcarea pe loc, deci Enter nu a căzut în timpul ei')
    await d.p.punePeTaste(CASUTA)
    await d.p.tasta('Enter')
    await panaCand(() => false, 1000)
  } finally { await d.lasaIncarcarea() }
  await d.p.asteapta(async () => !(await d.fisiere()).seIncarca, 'fișierul încărcat', 15_000)
  const plecat = await panaCand(async () => !(await d.scrisInCasuta()) && !(await d.fisiere()).nume.length, 15_000)
  if (plecat) { await ajunsOData(d, 'FISD1', text); return 'Enter apăsat în timpul încărcării a trimis mesajul, cu fișierul lui, o singură dată' }
  const ramas = await d.scrisInCasuta(), { nume: fisiere } = await d.fisiere()
  cere(ramas === text && fisiere.length === 1 && fisiere[0] === nume, `după Enter în timpul încărcării căsuța are „${ramas}” și ${fisiere.length} fișiere (${fisiere.join(', ')})`)
  cere(!ajunse(d, text).length, 'mesajul e și în căsuță, și la agent')
  await d.p.punePeTaste(CASUTA)
  await d.p.tasta('Enter')
  await plecatDinCasuta(d)
  await ajunsOData(d, 'FISD1', text)
  throw defect('enter-pierdut-la-incarcare', 'Enter apăsat cât se încărca fișierul s-a pierdut; textul și fișierul au rămas în căsuță, iar al doilea Enter le-a trimis o singură dată')
}

async function mesajDupaPlus(d) {
  // De trei ori: conversația veche rămânea activă o clipă, iar mesajul nimerea sau nu în ea.
  for (const [nume, gest] of [['PLUSA', '+'], ['PLUSB', '+'], ['PLUSC', 'Ctrl+N']]) {
    const veche = await d.conversatie(d.proiectul, `Veche ${nume}`)
    await d.trimite(`salut ${nume}-1`)
    const primul = await d.asteaptaMesaj(`${nume}-1`)
    await d.asteaptaRaspuns(`Am primit ${nume}-1`)
    await d.p.js(() => { window.__apasat = false; for (const fel of ['pointerdown', 'keydown']) window.addEventListener(fel, apasare => { if (apasare.key !== 'Control') window.__apasat = true }, { capture: true }) })
    if (gest === '+') await d.p.clic('[data-testid=sidebar-focus-new-task]'); else await d.p.tasta('ctrl+n')
    // Omul scrie imediat ce a apăsat „+”. Se așteaptă doar ca apăsarea să fi ajuns la pagină, nu și căsuța nouă.
    await d.p.asteapta(() => d.p.js(() => window.__apasat), `apăsarea ${gest}`, 10_000, 5)
    await d.p.scrie(`salut ${nume}-2`)
    await d.p.tasta('Enter')
    const alDoilea = await d.asteaptaMesaj('-2', 20_000, primul.t)
    cere(alDoilea.sesiune !== primul.sesiune, `mesajul de după ${gest} a intrat în conversația veche`)
    cere(alDoilea.text.includes(`salut ${nume}-2`), `din mesajul de după ${gest} s-au pierdut litere: a ajuns „${alDoilea.text.slice(-20)}”`)
    await d.asteaptaRaspuns(`Am primit ${nume}-2`)
    cere(!(await d.raspunsuri()).some(raspuns => raspuns.includes(`${nume}-1`)), 'mesajul nou stă pe ecran lângă conversația veche')
    await d.deschide(veche)
    await d.asteaptaRaspuns(`Am primit ${nume}-1`)
    cere(!(await d.raspunsuri()).some(raspuns => raspuns.includes(`${nume}-2`)), `conversația veche arată mesajul trimis după ${gest}`)
  }
  return 'mesajul scris imediat după „+” (de două ori) și după Ctrl+N a ajuns întreg și numai în conversația nouă'
}

/**
 * Cine trimite și deschide imediat altă conversație își găsește mesajul în a lui: plecat la agent sau întors în căsuță.
 * Defectele de aici apar numai uneori, deci se încearcă de opt ori, iar una greșită nu le oprește pe celelalte.
 */
async function trimiteSiPleaca(d) {
  const alta = await d.conversatie(d.proiectul, 'Alta')
  await d.trimite('salut ALTA-1')
  const dinAlta = await d.asteaptaMesaj('ALTA-1')
  await d.asteaptaRaspuns('Am primit ALTA-1')
  const soarta = [], gresite = []
  let numiDefect = null
  for (const litera of 'ABCDEFGH') {
    const nume = `PLEC${litera}`
    try {
      // Clicul vine odată cu Enter, apoi după ce căsuța s-a golit: mesajul e prins în alte momente ale plecării.
      soarta.push(await oPlecare(d, { nume, alta, dinAlta, dupaGolire: 'CFH'.includes(litera) }))
    } catch (cauza) {
      gresite.push(`${nume}: ${cauza.message}`)
      // Un defect cu nume se recunoaște numai dacă nimic altceva nu a mers greșit.
      numiDefect = numiDefect === null || numiDefect === cauza.defect ? cauza.defect ?? '' : ''
      if (await d.scrisInCasuta()) await d.goleste()
    }
  }
  if (gresite.length) throw Object.assign(new Error(`${gresite.length} din 8 plecări greșite: ${gresite.join('; ')}`), numiDefect ? { defect: numiDefect } : {})
  const deCate = ce => soarta.filter(una => una === ce).length
  return `mesajul a rămas al conversației lui de 8 ori din 8: ${deCate('agent')} plecate la agent, ${deCate('ciorna')} întoarse în căsuță`
}

async function oPlecare(d, { nume, alta, dinAlta, dupaGolire }) {
  const lui = await d.conversatie(d.proiectul, `Lui ${nume}`)
  await d.trimite(`salut ${nume}-1`)
  const primul = await d.asteaptaMesaj(`${nume}-1`)
  await d.asteaptaRaspuns(`Am primit ${nume}-1`)
  const rand = await d.p.asteapta(() => d.p.loc(`[data-codevalanche-sidebar-row="${alta.id}"]`), 'cealaltă conversație în listă')
  await d.trimite(`salut ${nume}-2`)
  if (dupaGolire) await d.p.asteapta(async () => !(await d.scrisInCasuta()), 'căsuța golită', 10_000, 5)
  await d.p.clicLa(rand.x, rand.y)
  await d.asteaptaRaspuns('Am primit ALTA-1')
  cere(!(await d.scrisInCasuta()).includes(nume), 'mesajul trimis a apărut în căsuța celeilalte conversații')
  await d.p.js((s) => document.querySelector(s).click(), `[data-codevalanche-sidebar-row="${lui.id}"]`)
  await d.asteaptaRaspuns(`Am primit ${nume}-1`)
  const plecat = () => d.aplicatie.jurnal().filter(una => una.fel === 'mesaj' && una.t > primul.t && una.text.includes(`${nume}-2`))
  const netrimis = () => d.p.js(text => [...document.querySelectorAll('[data-testid=codevalanche-lost-message]')].some(bula => bula.innerText.includes(text) && bula.innerText.includes("Didn't get through")), `salut ${nume}-2`)
  const inCasuta = async () => (await d.scrisInCasuta()).includes(`salut ${nume}-2`)
  // Un mesaj nelivrat stă întâi la „Checking…”, cât aplicația mai întreabă singură de el; se judecă unde ajunge la urmă.
  const unde = await d.p.asteapta(async () => plecat().length ? 'agent' : await inCasuta() ? 'ciorna' : await netrimis() ? 'netrimis' : null, `mesajul ${nume}-2, trimis înainte de a deschide altă conversație, la agent sau înapoi în căsuță`, 120_000)
  if (unde === 'ciorna') {
    cere(!await panaCand(() => plecat().length, 1500), 'mesajul e și în căsuță, și la agent')
    await d.goleste()
  } else if (unde === 'netrimis') {
    cere(!await panaCand(() => plecat().length, 1500), 'mesajul e arătat ca netrimis, dar a ajuns la agent')
    throw defect('mesaj-netrimis-la-plecare', 'mesajul a rămas în conversația lui cu „Didn\'t get through”')
  } else {
    await d.asteaptaRaspuns(`Am primit ${nume}-2`)
    cere(!await panaCand(inCasuta, 1500), 'mesajul e și în căsuță, și la agent')
    cere(plecat().length === 1, `mesajul a plecat de ${plecat().length} ori`)
    cere(plecat()[0].sesiune === primul.sesiune && plecat()[0].sesiune !== dinAlta.sesiune, 'mesajul a ajuns în altă conversație')
  }
  return unde
}

/**
 * Nimic nu are voie să țină mesajul pe loc cât se recitește lista de modele, veche de peste 30 de secunde.
 * Pe Linux mesajul însuși pornește recitirea. Pe Windows un Claude Code instalat cu npm nu e pornit pentru versiune, iar
 * lista lui se recitește în ritmul ferestrei, din minut în minut, fără legătură cu mesajul: acolo se așteaptă recitirea
 * și se trimite în timpul ei.
 */
async function pornireaAgentului(d) {
  await d.conversatie(d.proiectul, 'Pornire')
  await d.trimite('salut RAPID-1')
  await d.asteaptaRaspuns('Am primit RAPID-1')
  return d.p.windows ? mesajInTimpulListei(d) : listaPornitaDeMesaj(d)
}

async function listaPornitaDeMesaj(d) {
  await d.p.asteapta(() => {
    const ultima = d.aplicatie.jurnal().filter(rand => rand.fel === 'pornit' && rand.pentru !== 'conversatie').at(-1)
    return !ultima || Date.now() - ultima.t > 32_000
  }, 'lista de modele să se învechească', 120_000, 500)
  d.aplicatie.comanda('tine-lista')
  try {
    const trimisLa = await d.trimite('salut RAPID-2')
    const mesaj = await d.asteaptaMesaj('RAPID-2')
    await d.asteaptaRaspuns('Am primit RAPID-2')
    const secunde = ((mesaj.t - trimisLa) / 1000).toFixed(1)
    const citiri = () => d.aplicatie.jurnal().filter(rand => rand.t >= trimisLa && rand.fel === 'pornit' && ['versiune', 'ajutor', 'lista'].includes(rand.pentru))
    // Un pas poate porni în spatele mesajului. Al doilea pornește numai după ce primul a fost lăsat baltă: atunci mesajul stătea după ele.
    const inainte = citiri().filter(rand => rand.t <= mesaj.t)
    cere(inainte.length < 2, `mesajul a stat după citirea listei de modele: ${inainte.length} pași ai ei înaintea lui, ${secunde} s`)
    cere(await panaCand(() => citiri().length > 0, 20_000), 'nu a apărut: lista citită din nou în spatele mesajului; fără ea punctul nu a probat nimic')
    return `mesajul a ajuns la agent în ${secunde} s, iar lista s-a recitit în spatele lui`
  } finally { d.aplicatie.comanda('tine-lista', false) }
}

async function mesajInTimpulListei(d) {
  const deLa = Date.now()
  d.aplicatie.comanda('tine-lista')
  try {
    const citire = await panaCand(() => d.aplicatie.jurnal().find(rand => rand.fel === 'pornit' && rand.pentru === 'lista' && rand.t > deLa), 200_000)
    if (!citire) throw nemasurat('lista de modele nu s-a recitit în peste trei minute, deci nu s-a putut trimite un mesaj în timpul ei; reia proba')
    const trimisLa = await d.trimite('salut RAPID-2')
    const mesaj = await d.asteaptaMesaj('RAPID-2')
    await d.asteaptaRaspuns('Am primit RAPID-2')
    const secunde = (mesaj.t - trimisLa) / 1000
    // Lista de probă nu răspunde până nu ajunge mesajul, iar aplicația renunță la ea după vreo șase secunde: atât ar fi stat mesajul după ea.
    cere(secunde < 4, `mesajul trimis cât se recitea lista de modele a ajuns la agent abia după ${secunde.toFixed(1)} s`)
    return `mesajul trimis cât se recitea lista de modele a ajuns la agent în ${secunde.toFixed(1)} s, fără să o aștepte`
  } finally { d.aplicatie.comanda('tine-lista', false) }
}

async function vocea(d) {
  await d.conversatie(d.proiectul, 'Voce')
  await d.p.js(() => {
    // Ținut de fereastră: altfel WebKit îl poate strânge și face la loc fără microfonul de probă.
    const media = window.__media = navigator.mediaDevices ?? {}
    if (!navigator.mediaDevices) Object.defineProperty(navigator, 'mediaDevices', { value: media, configurable: true })
    media.getUserMedia = async () => {
      const sunet = window.__sunet = new AudioContext(), ton = sunet.createOscillator(), tarie = sunet.createGain(), unda = sunet.createOscillator(), adancime = sunet.createGain(), iesire = sunet.createMediaStreamDestination()
      ton.frequency.value = 180; tarie.gain.value = 0.4; unda.frequency.value = 3; adancime.gain.value = 0.3
      unda.connect(adancime).connect(tarie.gain); ton.connect(tarie).connect(iesire)
      ton.start(); unda.start(); await sunet.resume()
      return iesire.stream
    }
    media.enumerateDevices = async () => [{ deviceId: 'proba', kind: 'audioinput', label: 'Microfon de proba', groupId: 'proba', toJSON() { return this } }]
    const adevarat = window.fetch
    window.__voce = []
    window.fetch = async (cerere, optiuni) => {
      const adresa = new URL(cerere instanceof Request ? cerere.url : cerere, location.href), metoda = optiuni?.method ?? cerere.method ?? 'GET'
      if (!adresa.pathname.endsWith('/api/codevalanche-desktop/voice/transcribe')) return adevarat(cerere, optiuni)
      const raspuns = corp => new Response(JSON.stringify(corp), { headers: { 'content-type': 'application/json' } })
      if (metoda === 'GET') return raspuns({ ok: true, available: true, engine: 'local', label: 'Proba', destination: 'local' })
      const corp = JSON.parse(optiuni?.body ?? await cerere.text())
      const wav = Uint8Array.from(atob(corp.contentBase64 ?? ''), litera => litera.charCodeAt(0)), mostre = new Int16Array(wav.buffer, 44, (wav.length - 44) >> 1)
      window.__voce.push({ ms: corp.durationMs, varf: mostre.reduce((varf, una) => Math.max(varf, Math.abs(una)), 0) })
      return raspuns({ ok: true, text: 'cuvinte VOCE-1', detectedLanguage: 'en', detectedLanguageConfidence: 1, engine: 'local' })
    }
  })
  // Semnalul pe care îl dau setările când se schimbă motorul vocii: căsuța întreabă din nou.
  await d.p.js(eveniment => { window.dispatchEvent(new Event(eveniment)) }, CODEVALANCHE_VOICE_DESTINATIONS_CHANGED_EVENT)
  const microfon = '[data-testid=composer-voice-record]'
  const faza = () => d.p.js(s => document.querySelector(s)?.dataset.voicePhase ?? null, microfon)
  await d.p.clic(microfon)
  await d.p.asteapta(async () => await faza() === 'recording', 'înregistrarea pornită')
  await d.p.asteapta(() => d.p.js(() => window.__sunet?.currentTime > 1.5), 'o secundă și jumătate de vorbit')
  await d.p.clic(microfon)
  await d.p.asteapta(async () => (await d.scrisInCasuta()).includes('VOCE-1'), 'cuvintele dictate în căsuță')
  const bucati = await d.p.js(() => window.__voce)
  cere(bucati.length > 0 && bucati.some(bucata => bucata.varf > 1000), `la transcriere a ajuns liniște: ${JSON.stringify(bucati)}`)
  await d.goleste()
  return `sunetul a ajuns la transcriere (${bucati.length} bucăți), iar cuvintele în căsuță`
}

async function spatiulDinChat(d) {
  await d.conversatie(d.proiectul, 'Spatiu')
  const distante = () => d.p.js(() => {
    const randuri = [...document.querySelectorAll('[data-testid=studio-chat-message-user], [data-testid=studio-chat-message-assistant]')].map(rand => rand.getBoundingClientRect())
    return randuri.slice(1).map((rand, i) => Math.round(rand.top - randuri[i].bottom))
  })
  for (let i = 1; i <= 3; i += 1) { await d.trimite(`salut GOL-${i}`); await d.asteaptaRaspuns(`Am primit GOL-${i}`) }
  // Cât se închide tura, sub mesaj mai stă rândul folderului de lucru.
  await d.p.asteapta(async () => !(await d.p.loc(OPRESTE)), 'sfârșitul turei a treia', 20_000)
  let ture = await distante()
  await panaCand(async () => { const inainte = String(ture); ture = await distante(); return String(ture) === inainte }, 5000, 300)
  cere(ture.length === 5, `ecranul arată ${ture.length + 1} mesaje în loc de 6`)
  const [intrebare, raspuns] = [ture.filter((_, i) => i % 2 === 0), ture.filter((_, i) => i % 2 === 1)]
  for (const fel of [intrebare, raspuns]) cere(Math.max(...fel) - Math.min(...fel) <= 2, `spațiul dintre mesaje crește de la o tură la alta: ${ture.join(', ')} px`)
  await d.trimite('LUCREAZA MUT GOL4')
  await d.asteaptaMesaj('GOL4')
  const gol = await d.p.asteapta(() => d.p.js(() => {
    const viu = document.querySelector('[data-testid=codevalanche-live-status-line]')?.getBoundingClientRect()
    if (!viu) return null
    const deasupra = [...document.querySelectorAll('[data-testid=codevalanche-run-folder-line], [data-testid=studio-chat-message-user] *')].filter(e => e.children.length === 0 && e.textContent.trim()).map(e => e.getBoundingClientRect()).filter(r => r.height > 0 && r.bottom <= viu.top + 1)
    return { px: Math.round(viu.top - Math.max(...deasupra.map(r => r.bottom))), folder: Boolean(document.querySelector('[data-testid=codevalanche-run-folder-line]')) }
  }), 'linia „Working” sub mesaj')
  d.aplicatie.comanda('gata-GOL4')
  await d.asteaptaRaspuns('TERMINAT GOL4')
  // Până la linia vie era loc pentru un rând care nu mai vine: 100 px în 1.1.90, 52 px după reparație.
  cere(gol.px <= 75, `sub mesaj a rămas un gol de ${gol.px} px până la linia vie`)
  return `aceleași spații la fiecare tură (${ture.join(', ')} px); ${gol.px} px până la linia vie${gol.folder ? ', sub folderul de lucru' : ''}`
}

/** Cine a lucrat ca Guest și apoi intră în cont își găsește proiectele și conversațiile. */
async function contDupaGuest(d) {
  const { cont, profil } = d.aplicatie
  const lucrata = await d.conversatie(d.proiectul, 'Guest')
  await d.trimite('salut CONT-1')
  await d.asteaptaRaspuns('Am primit CONT-1')
  const proiecte = async () => (await d.api('/api/codevalanche/workspaces')).date.workspaces.map(unul => unul.id)
  const inainte = await proiecte()
  const omul = '[data-testid=codevalanche-sidebar-account-trigger]', adresa = path.join(profil, 'control', 'auth-request.json')
  await d.p.asteapta(async () => {
    const intra = await d.p.loc('[role=menuitem]', 'Sign in') ?? await d.p.loc(omul)
    if (!existsSync(adresa) && intra) await d.p.clicLa(intra.x, intra.y)
    return existsSync(adresa)
  }, 'pagina de conectare cerută de aplicație', 30_000, 1000)
  await cont.conecteaza(JSON.parse(readFileSync(adresa, 'utf8')).url)
  await d.p.asteapta(() => d.p.js(s => { const nume = document.querySelector(s)?.getAttribute('aria-label'); return nume && !nume.includes('Guest') }, omul), 'contul în locul lui Guest', 45_000, 250)
  // Fereastra se reîncarcă odată cu contul; o citire prinsă la mijloc se face din nou.
  const dupa = await d.p.asteapta(proiecte, 'lista proiectelor contului', 30_000, 500), pierdute = inainte.filter(id => !dupa.includes(id))
  cere(pierdute.length === 0, `după conectare lipsesc ${pierdute.length} din ${inainte.length} proiecte`)
  await d.deschide(lucrata)
  await d.asteaptaRaspuns('Am primit CONT-1')
  return `după conectare au rămas toate cele ${inainte.length} proiecte, iar conversația de dinainte se deschide`
}

/** Versiunea dinainte lucrează pe un profil al ei, apoi cea nouă pornește pe același profil, ca după o actualizare. */
async function actualizarePeste(_, { exe, precedenta, profilNou, pastreaza }) {
  const aplicatie = await profilNou('actualizare')
  try {
    const vechi = new Drum(aplicatie, null)
    await aplicatie.porneste(precedenta)
    await vechi.intraCaGuest()
    await vechi.opresteMascota()
    const proiect = await vechi.proiect('dinainte'), conversatie = await vechi.conversatie(proiect, 'Dinainte')
    await vechi.alege('Haiku 4.5')
    await vechi.trimite('salut VECHI-1')
    await vechi.asteaptaRaspuns('Am primit VECHI-1')
    await vechi.schimbaSetari(setari => ({ composer: { ...setari.composer, conversationTitleInstructions: 'setare-de-proba' } }))
    await aplicatie.opreste()

    const nou = new Drum(aplicatie, null)
    await aplicatie.porneste(exe)
    await nou.p.asteapta(() => nou.p.loc('[data-testid=project-tab-app-menu]'), 'aplicația nouă pe profilul vechi, fără intrare din nou')
    const { setari } = await nou.setari()
    cere(setari.composer?.conversationTitleInstructions === 'setare-de-proba' && setari.companion?.enabled === false, 'setările dinainte nu mai sunt')
    const proiecte = (await nou.api('/api/codevalanche/workspaces')).date.workspaces
    cere(proiecte.some(unul => unul.id === proiect.id), `proiectul dinainte lipsește; aplicația nouă arată ${proiecte.length} proiecte`)
    await nou.deschide(conversatie)
    await nou.asteaptaRaspuns('Am primit VECHI-1')
    await nou.trimite('salut NOU-2')
    await nou.asteaptaRaspuns('Am primit NOU-2')
    cere((await nou.raspunsuri()).some(raspuns => raspuns.includes('VECHI-1')), 'mesajele dinainte au dispărut după primul mesaj nou')
    return 'proiectul, conversația, modelul ales și setările au rămas, iar conversația veche merge mai departe'
  } catch (cauza) {
    await pastreaza(aplicatie, 'actualizare-profil')
    throw cauza
  } finally { await aplicatie.inchide() }
}

const FORME_VECHI = path.join(import.meta.dirname, '../../tests/fixtures/old-data/profile.json')
const scrieForma = (rand, forma) => { Object.assign(rand, forma.set); for (const camp of forma.remove ?? []) delete rand[camp] }

/**
 * Proiectul făcut din fereastră, fără descriere, și toate formele rămase pe disc de la versiuni vechi, puse într-un
 * profil adevărat și deschise pe rând. O singură valoare goală pe care ecranul nu o primea a ascuns o dată toate proiectele.
 */
async function profilVechi(_, { exe, profilNou, pastreaza }) {
  const aplicatie = await profilNou('vechi'), forme = JSON.parse(readFileSync(FORME_VECHI, 'utf8'))
  try {
    const d = new Drum(aplicatie, null)
    await aplicatie.porneste(exe)
    await d.intraCaGuest()
    await d.opresteMascota()
    await d.proiectDinFereastra('Fara descriere')
    await d.alege('Haiku 4.5')
    await d.trimite('salut GOL-1')
    await d.asteaptaRaspuns('Am primit GOL-1')

    const vechi = []
    for (const [i, forma] of [...forme.projects.map(una => ({ ...una, din: 'workspace.json' })), ...forme.projectModels.map(una => ({ ...una, din: 'studio-preferences.json' }))].entries()) {
      const proiect = await d.proiect(`vechi-${i}`)
      vechi.push({ forma, conversatie: await d.conversatie(proiect, `Vechi ${i}`) })
    }
    const deBaza = vechi[0].conversatie.proiect
    for (const [i, forma] of forme.conversations.entries()) vechi.push({ forma: { ...forma, din: 'conversations.json' }, conversatie: await d.conversatie(deBaza, `Veche ${i}`) })
    await aplicatie.opreste()

    for (const { forma, conversatie } of vechi) {
      const fisier = path.join(aplicatie.live, 'projects', 'local-dev', conversatie.proiect.id, '.creator', forma.din)
      const salvat = existsSync(fisier) ? JSON.parse(readFileSync(fisier, 'utf8')) : { schemaVersion: 1, workspaceId: conversatie.proiect.id, updatedAt: '2026-06-01T10:00:00.000Z' }
      if (forma.din === 'studio-preferences.json') salvat.studioModelPreference = forma.value
      else scrieForma(forma.din === 'conversations.json' ? salvat.conversations.find(una => una.id === conversatie.id) : salvat, forma)
      writeFileSync(fisier, JSON.stringify(salvat))
    }

    await aplicatie.porneste(exe)
    await d.p.asteapta(() => d.p.loc('[data-testid=project-tab-app-menu]'), 'aplicația pe un profil vechi')
    for (const [i, { forma, conversatie }] of vechi.entries()) {
      const spune = cauza => { throw new Error(`„${forma.case}” (${forma.din}): ${cauza.message}`) }
      await d.deschide(conversatie).catch(spune)
      await d.alege('Haiku 4.5').catch(spune)
      await d.trimite(`salut VECHE-${i}.`)
      await d.asteaptaRaspuns(`Am primit VECHE-${i}`).catch(spune)
    }
    return `proiectul făcut din fereastră fără descriere merge, iar cele ${vechi.length} forme vechi se deschid și răspund`
  } catch (cauza) {
    await pastreaza(aplicatie, 'vechi-profil')
    throw cauza
  } finally { await aplicatie.inchide() }
}

/** „Automatic”: modelul îl alege CLI-ul. Al doilea mesaj continuă aceeași sesiune, nu una nouă căreia i se povestește conversația. */
async function automatContinua(_, unelte) {
  return peAutomat('automat', unelte, async (d, raft) => {
    const cod = raft === 'Claude' ? 'AUTOC' : 'AUTOX', sesiuni = [], texte = []
    for (const i of [1, 2]) {
      await d.trimite(`salut ${cod}-${i}`)
      const { sesiune, text } = await ajunsPeAutomat(d, raft, `salut ${cod}-${i}`)
      sesiuni.push(sesiune); texte.push(text)
      await d.p.asteapta(async () => (await d.raspunsuri()).length >= i && !(await d.p.loc(OPRESTE)), 'sfârșitul turei', 45_000)
    }
    cere(sesiuni[0] && sesiuni[0] === sesiuni[1], `${raft} pe „Automatic” a pornit o sesiune nouă la al doilea mesaj`)
    cere(!texte[1].includes(`${cod}-1`), `${raft} pe „Automatic” a primit din nou toată conversația, ca text`)
    if (raft === 'Claude') await d.asteaptaRaspuns(`Am primit ${cod}-2`)
  }, rafturi => `al doilea mesaj a continuat aceeași sesiune la ${rafturi.join(' și la ')}`)
}

/** Un fișier trimis fără model numit era refuzat înainte să pornească agentul, iar mesajul următor rămânea pe loc. */
async function fisierPeAutomat(_, unelte) {
  return peAutomat('automat-fisier', unelte, async (d, raft) => {
    const cod = raft === 'Claude' ? 'AFISC' : 'AFISX'
    await d.ataseaza('nota-proba.txt', `continut nota ${cod}`)
    await d.p.asteapta(async () => !(await d.fisiere()).seIncarca, 'fișierul încărcat', 15_000)
    await d.trimite(`citeste ${cod}-1`)
    const primul = await ajunsPeAutomat(d, raft, `citeste ${cod}-1`)
    cere(primul.cuFisier, `${raft} pe „Automatic” a primit mesajul fără fișierul lui`)
    await d.p.asteapta(async () => (await d.raspunsuri()).length >= 1 && !(await d.p.loc(OPRESTE)), 'sfârșitul turei', 45_000)
    await d.trimite(`salut ${cod}-2`)
    await ajunsPeAutomat(d, raft, `salut ${cod}-2`)
  }, rafturi => `fișierul a ajuns la ${rafturi.join(' și la ')}, iar mesajul de după el a plecat singur`)
}

/** Aceeași probă la OpenAI și la Claude, fiecare în conversația ei pe „Automatic”, într-un profil fără model ales. */
async function peAutomat(nume, { exe, profilNou, pastreaza }, proba, spune) {
  const aplicatie = await profilNou(nume, { folderClaude: true })
  try {
    const d = new Drum(aplicatie, aplicatie.codex), rafturi = ['OpenAI', 'Claude']
    await aplicatie.porneste(exe)
    await d.intraCaGuest()
    await d.opresteMascota()
    d.proiectul = await d.proiect(nume)
    for (const raft of rafturi) {
      await d.conversatie(d.proiectul, `Automatic ${raft}`)
      await d.alegeAutomat(raft)
      await proba(d, raft)
    }
    return spune(rafturi)
  } catch (cauza) {
    await pastreaza(aplicatie, `${nume}-profil`)
    throw cauza
  } finally { await aplicatie.inchide() }
}

async function ajunsPeAutomat(d, raft, text) {
  if (raft === 'Claude') { const mesaj = await d.asteaptaMesaj(text); return { sesiune: mesaj.sesiune, text: mesaj.text, cuFisier: cuFisier(mesaj) } }
  const gasita = await d.p.asteapta(() => d.codex.cereri.find(una => una.ultimul.includes(text)), `mesajul ${text} la Codex`)
  await d.asteaptaRaspuns(gasita.raspuns)
  return { sesiune: gasita.conversatie, text: gasita.ultimul, cuFisier: /nota-proba|continut nota/u.test(gasita.intreaga) }
}

/**
 * Enter imediat după o pornire, cu modelul ales la pornirea dinainte: mesajul trebuie să ajungă la el.
 * Defectul știut: butonul încă nu îl arată, iar mesajul pleacă o dată, întreg, la Codex; abia apoi apare modelul ales.
 */
async function enterDupaPornire(_, { exe, profilNou, pastreaza }) {
  const aplicatie = await profilNou('graba'), ALES = 'Haiku 4.5', text = 'salut GRABA-1'
  try {
    const d = new Drum(aplicatie, aplicatie.codex)
    await aplicatie.porneste(exe)
    await d.intraCaGuest()
    await d.opresteMascota()
    d.proiectul = await d.proiect('graba')
    await d.conversatie(d.proiectul, 'Alege')
    await d.alege(ALES)
    await d.trimite('salut GRABA-0')
    await d.asteaptaRaspuns('Am primit GRABA-0')
    await aplicatie.opreste()
    await aplicatie.porneste(exe, 50)
    await d.p.asteapta(() => d.p.loc('[data-testid=project-tab-app-menu]'), 'aplicația gata de lucru', 60_000, 50)
    await d.conversatie(d.proiectul, 'Graba')
    await d.scrie(text)
    const scris = await d.modelulScris()
    await d.p.tasta('Enter')
    const laClaude = () => ajunse(d, text), laCodex = () => d.codex.cereri.filter(una => una.ultimul.includes(text))
    await d.p.asteapta(() => laClaude().length || laCodex().length, `mesajul trimis imediat după pornire, la un agent; pe buton scria „${scris}”`, 45_000)
    cere(!await panaCand(() => laClaude().length + laCodex().length > 1, 2000), 'mesajul trimis imediat după pornire a ajuns de două ori')
    if (laClaude().length) {
      cere(/haiku/u.test(laClaude()[0].model), `mesajul trimis imediat după pornire a ajuns la Claude pe „${laClaude()[0].model}”, nu pe ${ALES}`)
      return `mesajul trimis imediat după pornire a ajuns la Claude, pe ${ALES}; pe buton scria „${scris}”`
    }
    const [{ model }] = laCodex()
    cere(!scris.includes(ALES), `pe buton scria deja „${scris}”, dar mesajul trimis imediat după pornire a ajuns la Codex, pe ${model}`)
    await d.asteaptaModelulAles(ALES)
    cere(!await panaCand(() => laClaude().length + laCodex().length > 1, 2000), 'mesajul trimis imediat după pornire a plecat încă o dată când a apărut modelul ales')
    throw defect('alt-agent-imediat-dupa-pornire', `mesajul trimis imediat după pornire a ajuns la Codex, pe ${model}, nu la Claude pe ${ALES}; pe buton scria „${scris}”, iar modelul ales a apărut după`)
  } catch (cauza) {
    await pastreaza(aplicatie, 'graba-profil')
    throw cauza
  } finally { await aplicatie.inchide() }
}

/** Clicul pe cardul unui server din launch.json îl pornește și îi deschide pagina. */
async function cardLocal(d) {
  const { rootDir } = d.proiectul, port = await portLiber()
  mkdirSync(path.join(rootDir, '.claude'), { recursive: true })
  writeFileSync(path.join(rootDir, 'server-proba.mjs'), "import http from 'node:http'\nhttp.createServer((cerere, raspuns) => raspuns.end('pagina CARD-1')).listen(Number(process.env.PORT), '127.0.0.1')\n")
  writeFileSync(path.join(rootDir, '.claude', 'launch.json'), JSON.stringify({ configurations: [{ name: 'Magazin de proba', port, runtimeExecutable: process.execPath, runtimeArgs: ['server-proba.mjs'] }] }))
  await d.conversatie(d.proiectul, 'Card')
  await d.p.tasta('ctrl+t')
  const raspunde = async () => (await fetch(`http://127.0.0.1:${port}/`).catch(() => null))?.ok === true
  cere(!(await raspunde()), 'serverul mergea dinainte de clic')
  await d.p.clic('[data-testid=codevalanche-browser-launch-server-row]', { text: 'Magazin de proba' })
  await d.p.asteapta(raspunde, 'serverul proiectului pornit de clicul pe card', 45_000, 250)
  // Pe Windows pagina serverului se deschide în locul cardului, după o clipă: un Stop apăsat atunci nimerește în ea.
  // Omul regăsește cardul într-un tab nou. Pe Linux pagina se deschide în browserul sistemului.
  if (d.p.windows) await d.p.asteapta(async () => !(await d.p.loc('[data-testid=codevalanche-browser-local-servers-home]')), 'pagina serverului deschisă în locul cardului', 20_000)
  await d.p.clic('[data-testid=codevalanche-browser-new-tab]')
  // Aici butonul deschide un meniu, cu tabul nou pe primul rând.
  if (d.p.windows) await d.p.clic('[data-testid=codevalanche-browser-new-tab-menu-new-tab]')
  await d.p.clic('[data-testid=codevalanche-browser-launch-server-stop]')
  await d.p.asteapta(async () => !(await raspunde()), 'serverul oprit din card', 20_000, 250)
  return 'clicul pe card a pornit serverul proiectului, iar Stop l-a oprit'
}

/** `numaiPe`: unde se poate proba; publicarea cere chitanța fiecărei platforme, deci un punct nu dispare. */
const PUNCTE = [
  { id: 'codex', nume: 'Codex primește mesajul după schimbarea instrucțiunilor', probeaza: codexDupaSchimbareaInstructiunilor },
  { id: 'oprire', nume: 'Stop, și Esc cu text în căsuță', probeaza: oprireCuText },
  { id: 'fisier', nume: 'Fișier trimis cât lucrează agentul', probeaza: fisierInLucru },
  { id: 'fisier-devreme', nume: 'Enter apăsat cât fișierul încă se încarcă', probeaza: fisierDevreme },
  { id: 'plus', nume: 'Mesajul scris imediat după „+” ajunge în conversația nouă', probeaza: mesajDupaPlus },
  { id: 'pleaca', nume: 'Mesajul trimis chiar înainte de a deschide altă conversație', probeaza: trimiteSiPleaca },
  { id: 'voce', nume: 'Vocea ajunge la transcriere', probeaza: vocea },
  { id: 'spatiu', nume: 'Spațiul din chat nu crește', probeaza: spatiulDinChat },
  { id: 'pornire', nume: 'Agentul pornește fără să aștepte lista de modele', probeaza: pornireaAgentului },
  // Continuarea sesiunii pe „Automatic” intră după 1.1.91.
  { id: 'automat', nume: '„Automatic” continuă aceeași sesiune la Codex și la Claude', probeaza: automatContinua, cereFisierul: 'desktop/native/rust/codevalanche-agent-runtime/src/actors/claude_default_model.rs' },
  { id: 'automat-fisier', nume: 'Fișier trimis pe „Automatic”', probeaza: fisierPeAutomat },
  { id: 'graba', nume: 'Enter imediat după pornire ajunge la modelul ales', probeaza: enterDupaPornire },
  // Pe Windows aplicația nu poate fi trimisă la un serviciu de conturi fals fără o ușă în plus în ea.
  { id: 'cont', nume: 'Conectarea după Guest păstrează proiectele', probeaza: contDupaGuest, numaiPe: 'linux' },
  // Funcția intră după 1.1.91; punctul se aprinde singur odată cu codul ei.
  { id: 'card', nume: 'Clicul pe un card local pornește proiectul', probeaza: cardLocal, cereFisierul: 'app/studio/_components/codevalancheStudioLaunchServers.ts' },
  { id: 'actualizare', nume: 'Actualizarea peste versiunea dinainte păstrează datele', probeaza: actualizarePeste },
  { id: 'vechi', nume: 'Proiectul fără descriere și datele versiunilor vechi se deschid', probeaza: profilVechi },
  // La urmă: închide aplicația celorlalte puncte, ca să nu măsoare și munca ei.
  { id: 'viteza', nume: 'Nimic nu merge mai încet decât în versiunea dinainte', probeaza: viteza },
]
const RADACINA = path.join(import.meta.dirname, '../..')
export const puncteDeProbat = platforma => PUNCTE.filter(punct => (!punct.numaiPe || punct.numaiPe === platforma)
  && (!punct.cereFisierul || existsSync(path.join(RADACINA, punct.cereFisierul))))
