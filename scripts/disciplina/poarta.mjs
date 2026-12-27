#!/usr/bin/env node
// Poarta: o singură comandă care spune dacă un commit are voie să intre într-o versiune.
//
//   node scripts/disciplina/poarta.mjs [--chitanta <dosar>] [--baza <commit>] [--fara-locale]
//
// --baza <commit>: commitul de la care pleacă schimbarea (ținta unui pull request). Cu el, un plafon
// ridicat sau o lege scoasă din registru opresc poarta.
// --fara-locale: sare protecțiile care țin doar de copia de pe disc (cârligele git); îl dă verificarea de pe GitHub.
//
// Rulează toate verificările de disciplină, pe rând, până la capăt (nu se oprește la prima roșie,
// ca să se vadă tot ce e de reparat), și scrie o chitanță pentru exact acel commit:
//   <dosar>/disciplina-<commit>.json
// Lanțul de versiuni cere chitanța commit-ului pe care îl construiește. Fără chitanță verde,
// versiunea nu se numește gata. Gardurile cu inventar cer listele lor în fiecare rulare.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { reperDinDepozit } from './gard-nou.mjs'

const aici = path.dirname(fileURLToPath(import.meta.url))
const repo = path.join(aici, '../..')
export const GARDURI_CU_LISTA = ['configurare', 'contracte', 'arhitectura', 'organizare', 'tokenuri']
const BAZA_MOTOR_NODE = reperDinDepozit(repo, 'af2531a1222443a97865e452f680d50942e0a80f')
const BAZA_CALE_SETARI = reperDinDepozit(repo, 'fe8c08cadf50e8cf12f17c5dda4d5d8e52c645a1')

/** Pașii porții pentru un depozit, inclusiv gardurile obligatorii. */
export function pasi(areLista, bazaSchimbarii, faraLocale = false) {
  const bazaStari = bazaSchimbarii && !/^0+$/u.test(bazaSchimbarii) ? bazaSchimbarii : 'HEAD'
  const bazaMotorNode = bazaStari === 'HEAD' ? BAZA_MOTOR_NODE : bazaStari
  const bazaCaleSetari = bazaStari === 'HEAD' ? BAZA_CALE_SETARI : bazaStari
  const baza = [
    { id: 'legi', ce: 'legile și plafoanele lor', argv: ['legi.mjs', ...(bazaSchimbarii ? ['--fata-de', bazaSchimbarii] : [])] },
    { id: 'texte-rust', ce: 'propoziții englezești noi în Rust', argv: ['texte-rust.mjs'] },
    { id: 'coduri-eroare', ce: 'coduri de eroare noi necunoscute de interfață', argv: ['coduri-eroare.mjs'] },
    { id: 'protectii-oprite', ce: 'protecții oprite cu termenul trecut sau întinse', argv: ['protectii-oprite.mjs', ...(faraLocale ? ['--fara-locale'] : []), ...(bazaSchimbarii ? ['--fata-de', bazaSchimbarii] : [])] },
    { id: 'suprafata-testelor', ce: 'teste șterse sau oprite fără motiv scris', argv: ['suprafata-testelor.mjs', ...(bazaSchimbarii ? ['--fata-de', bazaSchimbarii] : [])] },
    { id: 'teste-golite', ce: 'teste rămase fără nicio verificare', argv: ['teste-golite.mjs', ...(bazaSchimbarii ? ['--fata-de', bazaSchimbarii] : [])] },
    { id: 'teste-numite', ce: 'teste și surse numite de liste și contracte care nu există', argv: ['teste-numite.mjs'] },
    { id: 'esec-reusit', ce: 'salvări eșuate anunțate ca reușite', argv: ['esec-reusit.mjs'] },
    { id: 'zone-protejate', ce: 'aprobarea modificărilor în zonele protejate', argv: ['zone-protejate.mjs'] },
    { id: 'exceptii-montate', ce: 'excepții noi pentru testele montate', argv: ['../testing/montate.mjs', '--verifica-lista'] },
    { id: 'catch-gol', ce: 'clauze catch TypeScript goale noi', argv: ['catch-gol.mjs', ...(bazaSchimbarii ? ['--fata-de', bazaSchimbarii] : [])] },
    { id: 'once-lock', ce: 'statice OnceLock noi în Rust', argv: ['once-lock.mjs', ...(bazaSchimbarii ? ['--fata-de', bazaSchimbarii] : [])] },
    { id: 'default-compunere', ce: 'derivări Default noi în structurile de compoziție Rust', argv: ['default-compunere.mjs', ...(bazaSchimbarii ? ['--fata-de', bazaSchimbarii] : [])] },
    { id: 'unsafe-safety', ce: 'blocuri și implementări unsafe noi fără explicație SAFETY', argv: ['unsafe-safety.mjs', ...(bazaSchimbarii ? ['--fata-de', bazaSchimbarii] : [])] },
    { id: 'relay-node', ce: 'înscrieri noi de rute care cad implicit pe Node', argv: ['relay-node.mjs', ...(bazaSchimbarii ? ['--fata-de', bazaSchimbarii] : [])] },
    { id: 'motor-node', ce: 'fișiere de produs noi cu importuri Node în afara construirii', argv: ['motor-node-reachability.mjs', '--fata-de', bazaMotorNode] },
    { id: 'cale-setari', ce: 'acces direct nou la fișierul de setări al aplicației', argv: ['cale-setari.mjs', '--fata-de', bazaCaleSetari] },
    { id: 'rust-fara-panica', ce: 'apeluri noi unwrap, expect, panic și todo în Rust de produs', argv: ['rust-fara-panica.mjs', ...(bazaSchimbarii ? ['--fata-de', bazaSchimbarii] : [])] },
    { id: 'clippy-pilot', ce: 'regulile Clippy în codevalanche-sha256 și codevalanche-process-birth', argv: ['clippy-pilot.mjs'] },
    { id: 'clippy-agent-control', ce: 'regulile Clippy în crate-ul de producție codevalanche-agent-control', argv: ['clippy-pilot.mjs', '--agent-control'] },
    { id: 'clippy-agent-durable-writer', ce: 'regulile Clippy în crate-ul de producție codevalanche-agent-durable-writer', argv: ['clippy-pilot.mjs', '--agent-durable-writer'] },
    { id: 'clippy-projects-lead', ce: 'regulile Clippy în crate-ul de producție codevalanche-projects-lead', argv: ['clippy-pilot.mjs', '--projects-lead'] },
    { id: 'clippy-native-protocol', ce: 'regulile Clippy în crate-ul de producție codevalanche-native-protocol', argv: ['clippy-pilot.mjs', '--native-protocol'] },
    { id: 'clippy-preview-node', ce: 'regulile Clippy în crate-ul de producție codevalanche-preview-node', argv: ['clippy-pilot.mjs', '--preview-node'] },
    { id: 'clippy-acp-client', ce: 'regulile Clippy în crate-ul de producție codevalanche-acp-client', argv: ['clippy-pilot.mjs', '--acp-client'] },
    { id: 'clippy-cli-discovery', ce: 'regulile Clippy în crate-ul de producție codevalanche-cli-discovery', argv: ['clippy-pilot.mjs', '--cli-discovery'] },
    { id: 'clippy-codex-adapter', ce: 'regulile Clippy în crate-ul de producție codevalanche-codex-adapter', argv: ['clippy-pilot.mjs', '--codex-adapter'] },
    { id: 'clippy-download-protocol', ce: 'regulile Clippy în crate-ul de producție codevalanche-download-protocol', argv: ['clippy-pilot.mjs', '--download-protocol'] },
    { id: 'serde-disc', ce: 'tipuri de disc noi care refuză câmpuri necunoscute', argv: ['serde-disc.mjs', ...(bazaSchimbarii ? ['--fata-de', bazaSchimbarii] : [])] },
    { id: 'asteptari-fixe', ce: 'așteptări fixe noi în teste', argv: ['asteptari-fixe.mjs', ...(bazaSchimbarii ? ['--fata-de', bazaSchimbarii] : [])] },
    { id: 'cereri-fara-termen', ce: 'cereri directe sau fără termen noi în ecrane și în Browser Remote', argv: ['cereri-directe.mjs'] },
    { id: 'reincercari', ce: 'reîncercări fără capăt (număr de încercări sau termen) în ecrane', argv: ['reincercari.mjs'] },
    { id: 'fs-sync-ui', ce: 'apeluri sincrone noi la fișiere pe drumul UI/pornire', argv: ['fs-sync-ui.mjs', ...(bazaSchimbarii ? ['--fata-de', bazaSchimbarii] : [])] },
    { id: 'stari-react', ce: 'stări booleene React noi', argv: ['stari-react.mjs', '--fata-de', bazaStari] },
    { id: 'forma-fereastra-raport', ce: 'raportul conversației derivă câmpurile ferestrei din funcția care le calculează', argv: ['../../tests/chat/codevalanche-studio-transcript-history-reach.test.mts'] },
    { id: 'canale-agent', ce: 'canale fără plafon noi pe traseele native de agent', argv: ['canale-agent.mjs', ...(bazaSchimbarii ? ['--fata-de', bazaSchimbarii] : [])] },
    { id: 'fara-polling', ce: 'apeluri noi de polling cu setInterval', argv: ['fara-polling.mjs', ...(bazaSchimbarii ? ['--fata-de', bazaSchimbarii] : [])] },
    { id: 'scrieri-directe', ce: 'scrieri directe noi în afara scriitorilor canonici', argv: ['scrieri-directe.mjs', ...(bazaSchimbarii ? ['--fata-de', bazaSchimbarii] : [])] },
    { id: 'porniri-shell', ce: 'porniri directe noi în afara lansatorului platformei', argv: ['porniri-shell.mjs', ...(bazaSchimbarii ? ['--fata-de', bazaSchimbarii] : [])] },
    { id: 'constructoare-rust', ce: 'constructori Command noi în afara contained_process', argv: ['constructoare-rust.mjs', ...(bazaSchimbarii ? ['--fata-de', bazaSchimbarii] : [])] },
    { id: 'taskuri-preview', ce: 'lansări directe noi în proprietarii sesiunii preview', argv: ['taskuri-preview.mjs', ...(bazaSchimbarii ? ['--fata-de', bazaSchimbarii] : [])] },
    { id: 'taskuri-preview-spatiu', ce: 'lansări directe noi în sesiunea preview a spațiului', argv: ['taskuri-preview.mjs', '--spatiu', ...(bazaSchimbarii ? ['--fata-de', bazaSchimbarii] : [])] },
    { id: 'taskuri-preview-proxy', ce: 'lansări directe noi în proxy-ul sesiunii preview', argv: ['taskuri-preview.mjs', '--proxy', ...(bazaSchimbarii ? ['--fata-de', bazaSchimbarii] : [])] },
    { id: 'node-ci', ce: 'versiunea Node și instalarea strictă în CI Windows', argv: ['node-ci.mjs'] },
    { id: 'biblioteci', ce: 'versiunile, lacătele și avertismentele bibliotecilor', argv: ['biblioteci.mjs'] },
    { id: 'status-rulare', ce: 'contractul generat Rust–TypeScript al statusului rulării', argv: ['../contracts/generate-message-contract.mjs', '--check'] },
    // P04, execuția 36: o singură definiție pentru fiecare model persistent al rulării; nicio copie nouă scrisă de mână.
    { id: 'copii-model-rulare', ce: 'copii necontrolate ale statusurilor și evenimentelor rulării față de motor', argv: ['../contracts/run-status-copies.mjs'] },
    { id: 'istoric-rulare', ce: 'starea motorului afișată în istoricul rulării', argv: ['../../tests/chat/codevalanche-studio-send-history-authority.test.mts'] },
    { id: 'cursor-rulare', ce: 'starea rulării urmărite corespunde ultimei secvențe aplicate', argv: ['../../tests/chat/codevalanche-studio-run-cursor-authority.test.mts'] },
    { id: 'urmarire-rulare', ce: 'urmărirea rulării native respectă starea motorului la reconectare', argv: ['../../tests/chat/codevalanche-studio-native-follow-settlement.test.mts'] },
    { id: 'status-flux-trimite', ce: 'reluarea fluxului Trimite păstrează starea terminală și întrebarea curentă', argv: ['../../tests/chat/codevalanche-studio-live-status-authority.test.mts'] },
    { id: 'admitere-trimite', ce: 'o singură pornire pentru fiecare cheie Trimite aflată în curs', argv: ['../../tests/chat/send-gesture-one-id.test.mts'] },
    { id: 'stare-studio', ce: 'stările afișate de Studio citesc vederile comune ale motorului', argv: ['stare-studio.mjs'] },
    // P09/P10, execuția 36: clientul nu decide starea finală a rulării; tabelul tranzițiilor e cel al motorului.
    { id: 'verdict-motor', ce: 'cod client nou care decide singur starea finală a unei rulări', argv: ['verdict-motor.mjs'] },
    { id: 'verdict-doua-ferestre', ce: 'Stop cu confirmare întârziată și o a doua fereastră: ambele arată verdictul motorului', argv: ['../../tests/chat/codevalanche-studio-stop-two-clients-engine-verdict.test.mts'] },
    // Ș6, 28 nov 2026: o cheie lipsă într-una din limbi, un loc de completat stricat sau un text nou scris direct în ecran.
    { id: 'limbi', ce: 'text netradus, chei lipsă sau în plus în limbile aplicației', argv: ['../i18n/fara-text-netradus.mjs'] },
    // 25 dec 2026: fișierele scrise din lib/localization/texts sunt la zi și fiecare text respectă regulile limbii lui.
    { id: 'texte', ce: 'texte stricate sau fișiere generate rămase în urma lor', argv: ['../texts/texts.mjs', 'check'] },
    // 28 nov 2026: un panou mare montat la nivelul ferestrei fără limită de eroare, sau mai puține siguranțe decât erau.
    { id: 'sigurante-panouri', ce: 'panouri ale ecranului fără siguranță', argv: ['sigurante-panouri.mjs'] },
    { id: 'harta-codului', ce: 'harta codului și intrarea reală Trimite', argv: ['../architecture/codemap.mjs'] },
    { id: 'rute-spatiu-generate', ce: 'rutele generate de spațiu corespund declarațiilor Rust', argv: ['../contracts/workspace-routes-gen.mjs', '--check'] },
    { id: 'adrese-rute', ce: 'adrese de rute scrise de mână noi în ecrane', argv: ['adrese-rute.mjs', ...(bazaSchimbarii ? ['--fata-de', bazaSchimbarii] : [])] },
    { id: 'contract-task-nou', ce: 'prima trimitere folosește contractul de creare a conversației', argv: ['../../tests/contracts/workspace-conversation-create.test.mts'] },
    { id: 'chitanta-coada', ce: 'un răspuns pierdut la coadă se lămurește prin chitanța motorului', argv: ['../../tests/agents/codevalanche-queue-lost-response.test.mts'] },
    { id: 'reluare-coada', ce: 'reluarea la coadă păstrează cheia mesajului cu răspuns pierdut', argv: ['../../tests/chat/codevalanche-follow-up-refusal-conversation-isolation.test.mts'] },
    { id: 'contracte-export-rust', ce: 'exportul Rust al contractelor corespunde artefactelor', argv: ['../contracts/generate-rust-boundaries.mjs', '--check'] },
    { id: 'agent-actions', ce: 'Rust and Studio contracts for approval, question and cancel', argv: ['../contracts/check-agent-actions.mjs'] },
    // P28, 5 dec 2026: cutia neagră și paznicul firului ferestrei rămân legate în shell (scoase sau deconectate = roșu).
    { id: 'martori-cadere', ce: 'cutia neagră a căderilor și paznicul firului ferestrei sunt legate', argv: ['martori-cadere.mjs'] },
    // P03, 5 dec 2026: traseele Trimite și Stop, numărate pas cu pas; un salt nou peste plafon oprește.
    { id: 'salturi-trimite-stop', ce: 'salturile Trimite și Stop de la ecran la furnizor, sub plafon', argv: ['salturi-trimite-stop.mjs', ...(bazaSchimbarii ? ['--fata-de', bazaSchimbarii] : [])] },
    // P23, 5 dec 2026: fiecare cale de acces la fișiere, CLI și mod de permisiune are politică inventariată.
    { id: 'acces-fisiere', ce: 'căi de acces la fișiere, CLI-uri și moduri de permisiune fără politică inventariată', argv: ['acces-fisiere.mjs'] },
  ]
  const garduri = GARDURI_CU_LISTA.map(gard =>
    ({ id: `gard-${gard}`, ce: `avertismente noi la gardul „${gard}”`, argv: ['gard-nou.mjs', gard, ...(bazaSchimbarii ? ['--fata-de', bazaSchimbarii] : [])] }))
  // Knip intră în poartă după ce are listă.
  const knip = areLista('knip')
    ? { id: 'knip', ce: 'cod nefolosit nou (knip)', argv: ['knip.mjs', ...(bazaSchimbarii ? ['--fata-de', bazaSchimbarii] : [])] }
    : { id: 'knip', ce: 'codul nefolosit (knip)', faraLista: true }
  return [...baza, ...garduri, knip]
}

/** Verde doar dacă fiecare pas rulat a ieșit cu 0; absența listei Knip se vede separat. */
export function verdict(rezultate) {
  const rosii = rezultate.filter(r => !r.faraLista && r.iesire !== 0)
  return { ok: rosii.length === 0, rosii: rosii.map(r => r.id), faraLista: rezultate.filter(r => r.faraLista).map(r => r.id) }
}

// Păstrăm toate mesajele pentru diferența între versiuni. Doar consola are limită.
export function rezultatPas(pas, iesire, linii) {
  const opriri = linii.filter(l => l.startsWith('OPRIT'))
  if (pas.id === 'agent-actions' && iesire !== 0 && !opriri.length) {
    opriri.push(`OPRIT agent-actions exit=${iesire} diagnostics=0`)
  }
  return { id: pas.id, ce: pas.ce, iesire, spune: linii.at(-1) ?? '', opriri }
}

function main(argv) {
  const i = argv.indexOf('--chitanta')
  const dosar = path.resolve(i >= 0 ? argv[i + 1] : path.join(repo, 'test-results/disciplina'))
  const git = args => spawnSync('git', args, { cwd: repo, encoding: 'utf8' }).stdout.trim()
  const commit = git(['rev-parse', 'HEAD'])
  const curat = git(['status', '--porcelain', '-uno']) === ''
  const rezultate = []
  const j = argv.indexOf('--baza')
  const bazaSchimbarii = j >= 0 ? argv[j + 1] : undefined
  for (const pas of pasi(gard => existsSync(path.join(aici, 'garduri', `${gard}.json`)), bazaSchimbarii, argv.includes('--fara-locale'))) {
    if (pas.faraLista) { rezultate.push({ id: pas.id, ce: pas.ce, faraLista: true }); console.log(`FĂRĂ LISTĂ  ${pas.ce}`); continue }
    const r = spawnSync(process.execPath, [path.join(aici, pas.argv[0]), ...pas.argv.slice(1)], { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 28 })
    const iesire = r.status ?? 1
    const ultim = `${r.stdout}\n${r.stderr}`.trim().split('\n').filter(Boolean)
    const pasRulat = rezultatPas(pas, iesire, ultim)
    rezultate.push(pasRulat)
    console.log(`${iesire === 0 ? 'VERDE     ' : 'ROȘU      '} ${pas.ce}`)
    if (iesire !== 0) for (const l of pasRulat.opriri.slice(0, 20)) console.log(`            ${l}`)
  }
  const v = verdict(rezultate)
  mkdirSync(dosar, { recursive: true })
  const fisier = path.join(dosar, `disciplina-${commit.slice(0, 12)}.json`)
  writeFileSync(fisier, JSON.stringify({ schema: 'codevalanche.disciplina-chitanta@1', commit, arboreCurat: curat, comparatCu: bazaSchimbarii ?? null, facut: new Date().toISOString(), ...v, pasi: rezultate }, null, 1) + '\n')
  console.log(`${v.ok ? 'POARTA: VERDE' : `POARTA: ROȘU (${v.rosii.join(', ')})`} · commit ${commit.slice(0, 12)}${curat ? '' : ' · ARBORE CU MODIFICĂRI NESALVATE'} · chitanța: ${fisier}`)
  return v.ok ? 0 : 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
