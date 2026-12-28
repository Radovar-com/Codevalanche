#!/usr/bin/env node
// Martorii căderii (P28): cutia neagră a desktopului și paznicul firului ferestrei rămân legate.
//
//   node scripts/disciplina/martori-cadere.mjs            legăturile, citite din sursă (poarta, orice sistem)
//   node scripts/disciplina/martori-cadere.mjs --teste    și rulează testele Rust ale celor doi martori (Windows, CI rust-fleet)
//
//   node scripts/disciplina/martori-cadere.mjs --raport <cale absolută către logs/crash-box>
//
// Ce oprește (ieșire 1):
//   - cutia neagră nu mai e pornită la boot, panica nu mai scrie cutia, ieșirea motorului sau
//     căderea paginii WebView2 nu mai sunt notate, închiderea curată nu mai scrie sfârșitul sesiunii;
//   - paznicul firului ferestrei nu mai e pornit, nu mai întreabă firul ferestrei sau nu mai scrie
//     `main_thread_stall`, ori pragul lui trece de 5 secunde;
//   - funcția care face legătura nu mai e chemată de nicăieri din produs (deconectată, nu ștearsă);
//   - un test Rust al martorilor lipsește din sursă sau (cu --teste) nu rulează și trece;
//   - (P28 T3) un tip de incident din config/desktop-incidents.json nu are cauză, artefact, martor sau
//     declanșator în testul-tabel, ori un fel de proces WebView2 nu are rândul lui.
// Se citește doar codul de produs: comentariile și blocurile #[cfg(test)] nu contează ca legătură.
//
// Uneltele din acest dosar nu citesc mediul (process.env), în afară de ținta Cargo pentru --teste.
import { spawnSync } from 'node:child_process'
import { rustEnvironment } from '../rust-toolchain.mjs'
import { printLocalReports } from './citeste-incidente.mjs'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const aici = path.dirname(fileURLToPath(import.meta.url))
const repo = path.join(aici, '../..')
export const SHELL = 'desktop/src-tauri'
const SRC = `${SHELL}/src`

/** Fiecare martor: un apel care trebuie să existe în codul de produs al unui fișier. */
export const MARTORI = [
  { id: 'motor-atasat', fisier: 'lib.rs', cauta: /main_thread_watchdog::start\s*\(\s*app\.clone\(\),\s*runtime\.engine_link\(\)/u, ce: 'paznicul primește legătura runtime-ului real' },
  { id: 'motor-legatura', fisier: 'bootstrap.rs', cauta: /proxy\.engine_link\.clone\(\)/u, ce: 'legătura vine din serverul curent' },
  { id: 'motor-canal', fisier: 'proxy/mod.rs', cauta: /accept_loop\s*\(\s*listener,\s*context,\s*shutdown_rx,\s*signals\s*\)/u, ce: 'semnalul ajunge la serverul lansat' },
  { id: 'motor-revenire', fisier: 'proxy/engine_link.rs', cauta: /record\s*\(\s*"engine_link_recovered"/u, ce: 'revenirea legăturii este raportată' },
  { id: 'sesiune-anterioara', fisier: 'crash_diagnosis.rs', cauta: /last_observation\s*\(\s*logs,\s*m,\s*now\s*\)/u, ce: 'relansarea verifică ultimul incident al sesiunii anterioare' },
  { id: 'pagina-vizibila', fisier: 'window/page_process.rs', cauta: /\.admit_process_event\s*\(/u, ce: 'WebView2 confirmă blocarea vizibilă și exclude închiderea' },
  { id: 'paznic-inchidere', fisier: 'main_thread_watchdog.rs', cauta: /\.is_complete\(\)/u, ce: 'paznicul rămâne activ dacă închiderea eșuează' },
  { id: 'diagnostic-automat', fisier: 'crash_box.rs', cauta: /"diagnosis"\s*:\s*diagnosis::explain\s*\(/u, chemata: true, ce: 'cutia numește etapa, operația, cauza și încrederea' },
  { id: 'motor-verificat', fisier: 'main_thread_watchdog.rs', cauta: /link\.observe\s*\(/u, ce: 'paznicul observă legătura motorului' },
  { id: 'motor-asculta', fisier: 'proxy/mod.rs', cauta: /signals\.recv\s*\(\s*\)/u, ce: 'serverul nativ preia semnalul fără trafic' },
  { id: 'motor-expirare', fisier: 'proxy/engine_link.rs', cauta: /\.publisher_expired\s*\(/u, ce: 'paznicul verifică expirarea semnalelor' },
  { id: 'motor-raport', fisier: 'proxy/engine_link.rs', cauta: /crash_box::note_stall\s*\(/u, ce: 'blocajul motorului și revenirea lasă rapoarte' },
  { id: 'fereastra-raport', fisier: 'main_thread_watchdog.rs', cauta: /crash_box::note_stall\s*\(\s*"main_thread_stall"/u, ce: 'blocajul lasă raport înainte de revenire' },
  { id: 'fereastra-revenire', fisier: 'main_thread_watchdog.rs', cauta: /crash_box::note_stall\s*\(\s*"main_thread_recovered"/u, ce: 'revenirea lasă un raport' },
  { id: 'pagina-tacuta', fisier: 'window/page_watchdog.rs', cauta: /crash_box::note_stall\s*\(\s*"page_stall"/u, chemata: true, ce: 'tăcerea paginii lasă un raport' },
  { id: 'pagina-revenita', fisier: 'window/page_watchdog.rs', cauta: /crash_box::note_stall\s*\(\s*"page_recovered"/u, chemata: true, ce: 'revenirea paginii lasă un raport' },
  { id: 'paznic-modul', fisier: 'lib.rs', cauta: /\bmod\s+main_thread_watchdog\s*;/u, ce: 'modulul paznicului firului ferestrei e compilat în shell' },
  { id: 'paznic-pornit', fisier: 'lib.rs', cauta: /\bmain_thread_watchdog::start\s*\(/u, chemata: true, ce: 'paznicul firului ferestrei e pornit când se atașează runtime-ul' },
  { id: 'paznic-intreaba', fisier: 'main_thread_watchdog.rs', cauta: /\.run_on_main_thread\s*\(/u, ce: 'paznicul trimite verificarea pe firul ferestrei' },
  { id: 'paznic-asteapta', fisier: 'main_thread_watchdog.rs', cauta: /\.recv_timeout\s*\(\s*stall\s*\)/u, ce: 'paznicul măsoară răspunsul cu pragul de blocare' },
  { id: 'paznic-scrie', fisier: 'main_thread_watchdog.rs', cauta: /logging::warn\s*\(\s*"main_thread_stall"/u, chemata: true, ce: 'blocajul se scrie ca main_thread_stall' },
  { id: 'paznic-numeste', fisier: 'main_thread_watchdog.rs', cauta: /"running"\s*:\s*during/u, ce: 'blocajul numește lucrul început pe firul ferestrei' },
  { id: 'cutie-pornita', fisier: 'bootstrap.rs', cauta: /server_error_journal::install\s*\([^;]*crash_box::start\s*\(/u, chemata: true, ce: 'cutia neagră pornește la boot, în jurnalul erorilor shellului' },
  { id: 'cutie-sesiune', fisier: 'crash_box.rs', cauta: /\bbegin_session\s*\(\s*user_data/u, chemata: true, ce: 'pornirea citește sesiunea de dinainte' },
  { id: 'cutie-necurata', fisier: 'crash_box.rs', cauta: /if\s+let\s+Some\(reason\)\s*=\s*found\s*\{\s*write_box\s*\(/u, ce: 'o sesiune neînchisă lasă o cutie la pornirea următoare' },
  { id: 'cutie-panica', fisier: 'server_error_journal.rs', cauta: /std::panic::set_hook[\s\S]*crash_box::note_panic\s*\(/u, chemata: true, ce: 'panica scrie cutia din cârligul de panică' },
  { id: 'cutie-motor', fisier: 'sidecar_supervisor/monitor.rs', cauta: /crash_box::note_process_exit\s*\(/u, chemata: true, ce: 'ieșirea neașteptată a motorului scrie cutia' },
  { id: 'cutie-pagina', fisier: 'window/page_process.rs', cauta: /add_ProcessFailed[\s\S]*crash_box::note_page_process_failed\s*\(/u, chemata: true, ce: 'căderea unui proces WebView2 scrie cutia' },
  { id: 'cutie-inchidere', fisier: 'logging.rs', cauta: /crash_box::end_session\s*\(\s*\)/u, chemata: true, ce: 'închiderea aleasă de aplicație scrie sfârșitul sesiunii' },
  // P28 T3 (execuția 36): o panică dinaintea jurnalului de erori lasă și ea cutia.
  { id: 'cutie-panica-pornire', fisier: 'server_error_journal.rs', cauta: /fn\s+install_boot_panic_hook[\s\S]*?crash_box::note_boot_panic\s*\(/u, chemata: true, ce: 'panica de la pornire scrie cutia din cârligul de pornire' },
  { id: 'cutie-panica-pornire-legata', fisier: 'lib.rs', cauta: /server_error_journal::install_boot_panic_hook\s*\(/u, ce: 'cârligul de pornire e pus imediat după primul rând de jurnal' },
]

/** P28 T3: inventarul tipurilor de incident. */
const INVENTAR_INCIDENTE = 'config/desktop-incidents.json'
const TEST_TABEL = 'every_inventoried_incident_leaves_its_cause_and_artifact'
const TIPURI_ARTEFACT = new Set(['cutie', 'linie', 'nimic'])

/**
 * Fiecare incident are cauză, artefact, un martor existent și un declanșator pe care testul-tabel
 * îl cunoaște; fiecare fel de proces WebView2 numit de `kind_name` e un incident.
 */
export function verificaInventar(inventar, surse) {
  const opriri = []
  const ids = new Set(MARTORI.map(m => m.id))
  const cutie = [...surse].find(([cale]) => cale.endsWith('crash_box.rs'))?.[1] ?? ''
  const inceput = cutie.indexOf(`fn ${TEST_TABEL}`)
  const tabel = inceput < 0 ? '' : cutie.slice(inceput)
  const incidente = Array.isArray(inventar?.incidente) ? inventar.incidente : []
  if (incidente.length === 0) opriri.push(`OPRIT inventar: ${INVENTAR_INCIDENTE} nu are incidente`)
  const obligatory = ['note_panic', 'note_boot_panic', 'note_process_exit', 'main_thread_stall',
    'unclean_start', 'unclean_start_rotated', 'clean_close', 'page_stall', 'page_recovered',
    'window_pending', 'window_returned', 'listener_stall', 'listener_closed', 'publisher_stall', 'link_restored']
  for (const trigger of obligatory) {
    if (!incidente.some(inc => inc.declansator === trigger)) opriri.push(`OPRIT incident-${trigger}: lipsește din inventar`)
  }
  const seen = new Set()
  for (const inc of incidente) {
    if (!inc.id || seen.has(inc.id)) opriri.push(`OPRIT incident-${inc.id}: identificator lipsă sau repetat`)
    seen.add(inc.id)
    const nume = `OPRIT incident-${inc.id}`
    if (!inc.cauza) opriri.push(`${nume}: lipsește cauza`)
    if (!TIPURI_ARTEFACT.has(inc.artefact?.tip)) opriri.push(`${nume}: artefactul trebuie să fie cutie, linie sau nimic`)
    if (inc.artefact?.tip !== 'nimic' && !(inc.artefact?.campuri?.length && inc.artefact?.motiv)) opriri.push(`${nume}: artefactul nu spune motivul și câmpurile așteptate`)
    if (!ids.has(inc.martor)) opriri.push(`${nume}: martorul „${inc.martor}” nu e în martori-cadere`)
    if (!tabel.includes(`"${inc.declansator}" =>`)) opriri.push(`${nume}: declanșatorul „${inc.declansator}” nu e în testul ${TEST_TABEL}`)
  }
  const pagina = [...surse].find(([cale]) => cale.endsWith('window/page_process.rs'))?.[1] ?? ''
  const corp = pagina.match(/fn\s+kind_name[\s\S]*?\n\}/u)?.[0] ?? ''
  const feluri = [...corp.matchAll(/=>\s*"([a-z_]+)"/gu)].map(m => m[1])
  if (feluri.length === 0) opriri.push('OPRIT incident-webview2: kind_name din window/page_process.rs nu mai poate fi citit')
  for (const fel of feluri) if (!incidente.some(inc => inc.fel === fel)) opriri.push(`OPRIT incident-webview2-${fel}: felul de proces „${fel}” nu are rând în ${INVENTAR_INCIDENTE}`)
  return opriri
}

/** Testele Rust ale martorilor (nume complet în binarul de test al shellului). */
export const TESTE = [
  'window::page_watchdog::tests::recovery_of_a_reported_page_stall_excludes_time_suspended',
  'window::page_watchdog::tests::page_errors_drop_messages_stack_and_urls_before_diagnostics',
  'window::page_watchdog::tests::only_a_recent_visible_error_in_this_document_may_accompany_a_stall',
  'server_error_journal::crash_box::diagnosis_tests::stop_transport_and_reply_need_the_same_run_and_trace_in_either_order',
  'server_error_journal::crash_box::diagnosis_tests::known_panic_sites_distinguish_the_publisher_from_a_window_failure',
  'server_error_journal::crash_box::diagnosis_tests::the_next_launch_links_only_an_unresolved_event_of_the_same_session',
  'window::page_watchdog::tests::webview_hang_needs_visible_silence_once_per_episode_and_exit_skips_only_shutdown',
  'server_error_journal::crash_box::diagnosis_tests::different_faults_name_their_stage_operation_cause_and_confidence',
  'server_error_journal::crash_box::diagnosis_tests::correlate_only_fresh_same_session_steps_and_never_promote_context_to_cause',
  'server_error_journal::crash_box::diagnosis_tests::rotation_keeps_both_simultaneous_incidents_and_skips_foreign_files',
  'main_thread_watchdog::tests::blocked_window_is_reported_before_release_and_recovers_once_in_a_child',
  'proxy::engine_link_tests::stopped_listener_and_expired_publisher_are_distinct_and_recover',
  'native_live_state::tests::an_expired_engine_link_is_republished_once_on_wake_without_a_restart',
  'window::page_watchdog::tests::renderer_stall_and_return_leave_only_numeric_evidence_in_a_child',
  'window::page_watchdog::tests::sleep_gap_does_not_accuse_a_visible_page_and_real_silence_rearms',
  'server_error_journal::crash_box::process_tests::late_beat_cannot_reopen_a_clean_exit',
  'server_error_journal::crash_box::process_tests::panic_and_abrupt_exit_keep_causes_without_private_text',
  'server_error_journal::crash_box::process_tests::damaged_or_untrusted_markers_are_not_incident_payloads',
  'main_thread_watchdog::tests::a_window_thread_away_longer_than_the_stall_is_named_with_the_work_it_began',
  'main_thread_watchdog::tests::the_watchdog_ends_when_the_window_thread_is_gone',
  'server_error_journal::crash_box::tests::a_session_that_did_not_close_needs_a_box_and_a_closed_or_absent_one_does_not',
  'server_error_journal::crash_box::tests::the_next_start_writes_the_box_of_a_session_that_died_and_none_after_a_clean_close',
  'server_error_journal::crash_box::tests::a_start_after_a_session_that_did_not_close_writes_its_box',
  'server_error_journal::crash_box::tests::only_the_newest_boxes_are_kept',
  'server_error_journal::crash_box::tests::a_tail_is_the_last_whole_lines_and_a_missing_file_is_empty',
  'server_error_journal::crash_box::tests::every_inventoried_incident_leaves_its_cause_and_artifact',
]
const PRAG_MAXIM_SECUNDE = 5

/** Golește comentariile (păstrând lungimea liniilor) și scoate itemii marcați #[cfg(test)]. */
export function codDeProdus(text) {
  let iesire = ''
  let i = 0
  while (i < text.length) {
    const c = text[i]
    const urm = text[i + 1]
    if (c === '/' && urm === '/') {
      while (i < text.length && text[i] !== '\n') i += 1
      continue
    }
    if (c === '/' && urm === '*') {
      let adancime = 1
      i += 2
      while (i < text.length && adancime > 0) {
        if (text[i] === '/' && text[i + 1] === '*') { adancime += 1; i += 2; continue }
        if (text[i] === '*' && text[i + 1] === '/') { adancime -= 1; i += 2; continue }
        if (text[i] === '\n') iesire += '\n'
        i += 1
      }
      continue
    }
    if (c === '"') {
      let j = i + 1
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      iesire += text.slice(i, j + 1)
      i = j + 1
      continue
    }
    iesire += c
    i += 1
  }
  return scoateCfgTest(iesire)
}

function sfarsitItem(text, de) {
  let adancime = 0
  for (let i = de; i < text.length; i += 1) {
    const c = text[i]
    if (c === '"') { i += 1; while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1; continue }
    if (c === "'" && text[i + 2] === "'") { i += 2; continue }
    if (c === '{') adancime += 1
    else if (c === '}') { adancime -= 1; if (adancime === 0) return i + 1 }
    else if (c === ';' && adancime === 0) return i + 1
  }
  return text.length
}

function scoateCfgTest(text) {
  const semn = /#\[cfg\(test\)\]/gu
  let iesire = ''
  let de = 0
  for (let m = semn.exec(text); m; m = semn.exec(text)) {
    if (m.index < de) continue
    const sfarsit = sfarsitItem(text, m.index + m[0].length)
    iesire += text.slice(de, m.index)
    de = sfarsit
    semn.lastIndex = sfarsit
  }
  return iesire + text.slice(de)
}

function numeFunctieInJur(text, pozitie) {
  let nume
  for (const m of text.slice(0, pozitie).matchAll(/\bfn\s+([A-Za-z_]\w*)/gu)) nume = m[1]
  return nume
}

/**
 * Verifică martorii pe sursele date: `surse` = Map(cale relativă la src → text brut).
 * Răspunde lista opririlor (gol = verde).
 */
export function verificaMartori(surse) {
  const produs = new Map([...surse].filter(([cale]) => !/(^|\/)(tests?\/|[^/]*_tests?\.rs$)/u.test(cale)).map(([cale, text]) => [cale, codDeProdus(text)]))
  const opriri = []
  for (const martor of MARTORI) {
    const cheie = [...produs.keys()].find(cale => cale === martor.fisier || cale.endsWith(`/${martor.fisier}`))
    const text = cheie ? produs.get(cheie) : undefined
    const gasit = text?.match(martor.cauta)
    if (!gasit) { opriri.push(`OPRIT ${martor.id}: ${martor.ce} — lipsește din ${SRC}/${martor.fisier}`); continue }
    if (!martor.chemata) continue
    const functie = numeFunctieInJur(text, gasit.index)
    if (!functie) continue
    const apel = new RegExp(`(?<!fn\\s+)\\b${functie}\\s*(::<[^>]*>)?\\(`, 'u')
    const chemata = [...produs.values()].some(alt => apel.test(alt.replace(new RegExp(`\\bfn\\s+${functie}\\b`, 'gu'), '')))
    if (!chemata) opriri.push(`OPRIT ${martor.id}: ${martor.ce} — funcția ${functie} din ${SRC}/${martor.fisier} nu mai e chemată din produs`)
  }
  const paznic = [...surse].find(([cale]) => cale.endsWith('main_thread_watchdog.rs'))?.[1] ?? ''
  const prag = paznic.match(/const\s+STALL\s*:\s*Duration\s*=\s*Duration::from_(secs|millis)\((\d+)\)/u)
  const secunde = prag ? Number(prag[2]) / (prag[1] === 'millis' ? 1000 : 1) : Infinity
  if (!(secunde > 0 && secunde <= PRAG_MAXIM_SECUNDE)) opriri.push(`OPRIT paznic-prag: pragul blocării (STALL) trebuie să fie între 0 și ${PRAG_MAXIM_SECUNDE} secunde`)
  const toate = [...surse.values()].join('\n')
  for (const test of TESTE) {
    const nume = test.split('::').at(-1)
    if (!new RegExp(`#\\[test\\]\\s*(#\\[[^\\]]*\\]\\s*)*fn\\s+${nume}\\s*\\(`, 'u').test(toate)) opriri.push(`OPRIT test-${nume}: testul martorului lipsește din sursă`)
  }
  return opriri
}

function citesteSurse(radacina) {
  const surse = new Map()
  const mergi = dosar => {
    for (const intrare of readdirSync(dosar, { withFileTypes: true })) {
      const cale = path.join(dosar, intrare.name)
      if (intrare.isDirectory()) mergi(cale)
      else if (intrare.name.endsWith('.rs')) surse.set(path.relative(radacina, cale).split(path.sep).join('/'), readFileSync(cale, 'utf8'))
    }
  }
  mergi(radacina)
  return surse
}

/** Din ieșirea `cargo test`: testele cerute care nu au rulat cu `ok`. */
export function testeNetrecute(iesire, cerute = TESTE) {
  const trecute = new Set([...iesire.matchAll(/^test (\S+) \.\.\. ok\s*$/gmu)].map(m => m[1]))
  return cerute.filter(test => !trecute.has(test))
}

function ruleazaTeste() {
  const cargo = spawnSync('cargo', ['test', '--locked', '--manifest-path', path.join(repo, SHELL, 'Cargo.toml'), '--lib', '--', 'proxy::engine_link_tests::', 'main_thread_watchdog::', 'crash_box::', 'window::page_watchdog::', 'native_live_state::tests::an_expired_engine_link_is_republished_once_on_wake_without_a_restart'], { cwd: repo, env: rustEnvironment(), encoding: 'utf8', maxBuffer: 1 << 28, windowsHide: true })
  const iesire = `${cargo.stdout ?? ''}\n${cargo.stderr ?? ''}`
  const lipsa = testeNetrecute(iesire)
  const opriri = lipsa.map(test => `OPRIT test-rulat: ${test} nu a rulat sau nu a trecut`)
  if (cargo.status !== 0) {
    // Warnings at the end of stderr used to bury the actual test or build failure.
    const build = (cargo.stderr ?? '').split(/\r?\n/u)
    const first = build.findIndex(line => /^error(?:\[|:)/u.test(line))
    const relevant = first < 0 ? build.slice(-5) : build.slice(first, first + 18)
    const failures = (cargo.stdout ?? '').split(/\r?\n/u).slice(-30)
    opriri.push(`OPRIT cargo: testele shellului au ieșit cu ${cargo.status}\n${[...failures, ...relevant].join('\n')}`)
  }
  return opriri
}

function main(argv) {
  if (argv[0] === '--raport') {
    const code = argv.length === 2 ? printLocalReports(argv[1]) : 2
    if (code) console.error('Folosește --raport cu o cale locală absolută către dosarul crash-box.')
    return code
  }
  const surse = citesteSurse(path.join(repo, SRC))
  const opriri = verificaMartori(surse)
  let inventar = null
  try { inventar = JSON.parse(readFileSync(path.join(repo, INVENTAR_INCIDENTE), 'utf8')) } catch (eroare) { opriri.push(`OPRIT inventar: ${INVENTAR_INCIDENTE} nu se poate citi (${eroare.message})`) }
  if (inventar) opriri.push(...verificaInventar(inventar, surse))
  if (argv.includes('--teste') && opriri.length === 0) opriri.push(...ruleazaTeste())
  for (const oprire of opriri) console.log(oprire)
  console.log(opriri.length === 0
    ? `martori-cadere: VERDE · ${MARTORI.length} legături, ${inventar?.incidente?.length ?? 0} incidente inventariate, ${TESTE.length} teste${argv.includes('--teste') ? ' rulate' : ' în sursă'}`
    : `martori-cadere: ROȘU · ${opriri.length} opriri`)
  return opriri.length === 0 ? 0 : 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
