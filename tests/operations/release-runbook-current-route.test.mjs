// M-SCALE::SCL-16 (WP-OPSREADINESS): the release runbook is the single current
// operator route. It must name commands that exist, must not send the operator
// to the retired Electron runtime, must describe the GitHub Actions workflows
// that actually exist instead of denying them, and historical signing-status
// pages must say they are historical and point back to the current route.
import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = fileURLToPath(new URL("../..", import.meta.url))
const read = (relativePath) => readFileSync(path.join(repoRoot, relativePath), "utf8")

const RUNBOOK = "docs/LOCAL-RELEASE-PUBLISH.md"
const HISTORICAL_SIGNING_PAGE = "docs/SIGNED-UPDATE-CHANNEL-ENABLEMENT.md"
const CURRENT_ROUTE_SCRIPTS = [
  "verifica:schimbarea",
  "desktop:tauri:build:windows",
  "desktop:tauri:update-feed",
  "desktop:tauri:publish:public",
]

function packageScripts() {
  return JSON.parse(read("package.json")).scripts
}

// Everything before the first "## Historical" heading is the current route.
function currentRouteSection(markdown) {
  const index = markdown.search(/^## Historical/mu)
  return index === -1 ? markdown : markdown.slice(0, index)
}

test("every npm command in the runbook exists in package.json", () => {
  const scripts = packageScripts()
  const runbook = read(RUNBOOK)
  const commands = [...runbook.matchAll(/npm run ([A-Za-z0-9:_.-]+)/gu)].map((match) => match[1])
  assert.ok(commands.length >= CURRENT_ROUTE_SCRIPTS.length, "runbook names its commands")
  const missing = commands.filter((name) => !Object.prototype.hasOwnProperty.call(scripts, name))
  assert.deepEqual(missing, [], "documented npm scripts must exist")
})

test("the runbook names the whole current Tauri route and each script target exists", () => {
  const scripts = packageScripts()
  const current = currentRouteSection(read(RUNBOOK))
  const { suites } = JSON.parse(read("scripts/testing/verification-suites.json"))
  assert.ok(current.includes("npm run verifica:schimbarea -- --suita release:verify-production"))
  assert.equal(suites["release:verify-production"].shell, "node scripts/release/production-readiness.mjs")
  assert.ok(existsSync(path.join(repoRoot, "scripts/release/production-readiness.mjs")))
  assert.ok(suites.regression.steps.length > 0)
  for (const name of CURRENT_ROUTE_SCRIPTS) {
    assert.ok(current.includes(`npm run ${name}`), `current route names npm run ${name}`)
    const target = /\bnode\s+(\S+\.m?[jt]s)\b/u.exec(scripts[name])
    assert.ok(target, `package script ${name} invokes a node script`)
    assert.ok(existsSync(path.join(repoRoot, target[1])), `${target[1]} exists`)
  }
})

test("the current route does not direct the operator to the retired Electron runtime", () => {
  const current = currentRouteSection(read(RUNBOOK))
  assert.doesNotMatch(current, /electron/iu)
  assert.doesNotMatch(current, /dist-electron|latest\.yml.*electron-builder/u)
})

test("the runbook describes the GitHub Actions workflows that exist instead of denying them", () => {
  const runbook = read(RUNBOOK)
  assert.doesNotMatch(runbook, /GitHub Actions are not an execution path/u)
  assert.doesNotMatch(runbook, /Do not delegate any gate to GitHub Actions/u)
  const workflows = readdirSync(path.join(repoRoot, ".github/workflows")).filter((name) => /\.ya?ml$/u.test(name))
  assert.ok(workflows.length > 0)
  for (const workflow of workflows) {
    assert.ok(runbook.includes(`.github/workflows/${workflow}`), `runbook lists .github/workflows/${workflow}`)
  }
  const mentioned = [...runbook.matchAll(/\.github\/workflows\/([A-Za-z0-9._-]+\.ya?ml)/gu)].map((match) => match[1])
  for (const workflow of mentioned) {
    assert.ok(workflows.includes(workflow), `mentioned workflow ${workflow} exists`)
  }
  const nightly = read(".github/workflows/codevalanche-canonical-nightly.yml")
  assert.match(nightly, /run: npm run verifica:schimbarea -- --suita regression/u)
  assert.match(runbook, /codevalanche-canonical-nightly\.yml[^\n]*npm run verifica:schimbarea -- --suita regression/u)
})

test("the nightly run prepares its machine as the pull request jobs whose suites it repeats", () => {
  const nightly = read(".github/workflows/codevalanche-canonical-nightly.yml")
  const ci = read(".github/workflows/codevalanche-ci.yml")
  const jobs = ci.slice(ci.indexOf("\n  tests:"), ci.indexOf("\n  rust-fleet:"))
  const names = (text) => [...text.matchAll(/^ {6}- name: (.+?)\r?$/gmu)].map((match) => match[1])
  // The nightly prepares the native programs under its own step name and runs its own suite.
  const own = /^Prepare native |^Fast lane$|^Codevalanche V2$/u
  const missing = names(jobs).filter((name) => !own.test(name) && !names(nightly).includes(name))
  assert.deepEqual(missing, [])
  assert.match(nightly, /npm run test:prepare-native/u)
  assert.match(nightly, /fetch-depth: 0/u)
})

test("the nightly run builds every Rust program its suites read from CARGO_TARGET_DIR", () => {
  const nightly = read(".github/workflows/codevalanche-canonical-nightly.yml")
  const wanted = [
    ["tests/agents/fn3a-secret-stream.test.mts", "fn3a-secret-stream-probe"],
    ["tests/agents/fn3a-durable-writer.test.mts", "journal-probe"],
    ["tests/adapters/fn3b-deepseek-runtime.test.mts", "deepseek_run"],
  ]
  for (const [file, program] of wanted) {
    assert.ok(read(file).includes(program), `${file} no longer reads ${program}`)
    assert.ok(nightly.includes(`--example ${program}`), `the nightly run does not build ${program}`)
  }
  for (const line of ["--bin codevalanche-agent-process-host", '"CARGO_TARGET_DIR=$target" >>', '"FN3B_NODE='])
    assert.ok(nightly.includes(line), line)
})

test("the docs index does not repeat the contradicted Actions claim", () => {
  const index = read("docs/README.md")
  const row = index.split(/\r?\n/u).find((line) => line.includes("LOCAL-RELEASE-PUBLISH.md"))
  assert.ok(row, "docs index links the runbook")
  assert.doesNotMatch(row, /not an execution path/u)
})

test("the runbook keeps published state in dated receipts instead of a second manual inventory", () => {
  const runbook = read(RUNBOOK)
  assert.doesNotMatch(runbook, /\b\d+\.\d+\.\d{3,}\b/u, "no hand-maintained version numbers")
  assert.doesNotMatch(runbook, /\bzero users\b/iu)
  for (const evidence of [
    "creator-desktop-update-manifest.json",
    "codevalanche-desktop-tauri-build-receipt.json",
    "scripts/verify-codevalanche-desktop-tauri-artifact.mjs",
  ]) {
    assert.ok(runbook.includes(evidence), `runbook points to ${evidence}`)
  }
})

test("the runbook's public release destination matches the publisher default", () => {
  const publisher = read("scripts/publish-codevalanche-desktop-public-release.mjs")
  assert.match(publisher, /import \{[^}]*\bresolveCodevalancheDesktopReleaseRepo\b[^}]*\} from "\.\/codevalanche-desktop-release-destination\.mjs"/u,
    "publisher resolves its destination through the shared release-destination module")
  const destination = read("scripts/codevalanche-desktop-release-destination.mjs")
  const defaultRepo = /CODEVALANCHE_DESKTOP_DEFAULT_RELEASE_REPO = "([^"]+)"/u.exec(destination)
  assert.ok(defaultRepo, "publisher declares its default destination")
  assert.ok(read(RUNBOOK).includes(`\`${defaultRepo[1]}\``), "runbook names the publisher default destination")
})

test("the historical signing-status page is marked historical and points to the current route", () => {
  const head = read(HISTORICAL_SIGNING_PAGE).split(/\r?\n/u).slice(0, 8).join("\n")
  assert.match(head, /Historical/u)
  assert.match(head, /\(LOCAL-RELEASE-PUBLISH\.md\)/u)
})
