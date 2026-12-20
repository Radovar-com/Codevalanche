import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { citestePinRust, TINTA_WINDOWS } from './clippy-pilot.mjs'

const repo = fileURLToPath(new URL('../..', import.meta.url))
const citeste = fisier => readFileSync(path.join(repo, fisier), 'utf8')
const versiune = citeste('.node-version').trim()
const pkg = JSON.parse(citeste('package.json'))
const lock = JSON.parse(citeste('package-lock.json'))
const probleme = []
const npmrc = existsSync(path.join(repo, '.npmrc')) ? citeste('.npmrc') : ''
const engineStrict = npmrc.split(/\r?\n/u).filter(rand => /^\s*engine-strict\s*=/u.test(rand))

if (engineStrict.length !== 1 || !/^\s*engine-strict\s*=\s*true\s*$/u.test(engineStrict[0])) {
  probleme.push('.npmrc trebuie să declare engine-strict=true o singură dată')
}

if (pkg.engines?.node !== versiune || lock.packages?.['']?.engines?.node !== versiune) {
  probleme.push('versiunea Node diferă între .node-version, package.json și package-lock.json')
}

function esteWindows(job) {
  const runner = job['runs-on']
  const etichete = [runner?.labels ?? runner].flat().filter(eticheta => typeof eticheta === 'string')
  return etichete.some(eticheta => /^windows(?:-|$)/iu.test(eticheta)
    || (eticheta.includes('matrix.') && /"windows(?:-|"|$)/iu.test(JSON.stringify(job.strategy?.matrix ?? {}))))
}

function respectaOrdinea(steps, sequence) {
  const comenzi = (steps ?? []).flatMap(pas => (pas.run ?? '').split(/\r?\n/u))
    .map(rand => rand.split(/\s+#/u, 1)[0].trim())
  let anterior = -1
  for (const asteptat of sequence) {
    const pozitie = comenzi.indexOf(asteptat)
    if (pozitie <= anterior) return false
    anterior = pozitie
  }
  return true
}

const dosar = '.github/workflows'
const workflowCi = 'codevalanche-ci.yml'
const ci = parse(citeste(`${dosar}/${workflowCi}`))
const instalareStricta = 'npm ci --ignore-scripts --engine-strict'
const rustPin = citestePinRust(repo)
if (!rustPin || !respectaOrdinea(ci.jobs?.quality?.steps, [
  `rustup toolchain install ${rustPin} --profile minimal --component clippy --target ${TINTA_WINDOWS}`,
  'npm run disciplina -- --baza "${DISCIPLINE_BASE:-0}" --fara-locale',
])) {
  probleme.push(`${workflowCi} · quality: Rust ${rustPin}, Clippy și ținta ${TINTA_WINDOWS} trebuie instalate înainte de poartă`)
}
if (!respectaOrdinea(ci.jobs?.['rust-fleet']?.steps, [
  instalareStricta,
  'npm run verifica:schimbarea -- --suita rust:fleet',
])) {
  probleme.push(`${workflowCi} · rust-fleet: npm ci trebuie să preceadă suita Rust`)
}
if (!rustPin || !respectaOrdinea(ci.jobs?.['codevalanche-v2']?.steps, [
  instalareStricta,
  `rustup toolchain install ${rustPin} --profile minimal`,
  `rustup default ${rustPin}`,
  'cargo fetch --locked --manifest-path desktop/native/rust/Cargo.toml',
  'npm run test:prepare-native',
  'npm run verifica:schimbarea -- --suita test:codevalanche-v2',
])) {
  probleme.push(`${workflowCi} · codevalanche-v2: instalarea și pregătirea Rust nativă trebuie să preceadă suita V2`)
}

let instalari = 0
for (const fisier of readdirSync(path.join(repo, dosar)).filter(nume => /\.ya?ml$/u.test(nume))) {
  const workflow = fisier === workflowCi ? ci : parse(citeste(`${dosar}/${fisier}`))
  for (const [id, job] of Object.entries(workflow.jobs ?? {})) {
    if (!esteWindows(job)) continue
    let nodeFixat = false
    for (const pas of job.steps ?? []) {
      if (pas.uses?.startsWith('actions/setup-node@')) {
        nodeFixat = (pas.with?.['node-version'] ?? (pas.with?.['node-version-file'] === '.node-version' ? versiune : undefined)) === versiune
      }
      for (const rand of (pas.run ?? '').split(/\r?\n/u)) {
        const comanda = rand.split(/\s+#/u, 1)[0]
        if (!/^\s*(?:&\s*)?npm(?:\.cmd)?\s+ci(?:\s|$)/iu.test(comanda)) continue
        instalari += 1
        if (!nodeFixat || !/\s--engine-strict(?:=true)?(?:\s|$)/u.test(comanda)) {
          probleme.push(`${fisier} · ${id}: instalarea cere Node ${versiune} și npm ci --engine-strict`)
        }
      }
    }
  }
}

if (!instalari) probleme.push('nicio instalare npm găsită în joburile Windows')
for (const problema of probleme) console.error(`OPRIT: ${problema}`)
console.log(`Node CI Windows: ${instalari} instalări, ${probleme.length} probleme.`)
process.exitCode = probleme.length ? 1 : 0
