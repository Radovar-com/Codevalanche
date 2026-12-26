// Checks the public CI configuration. Never contact providers or deploy in these tests.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import { parse } from "yaml"

const REPO_ROOT = path.resolve(import.meta.dirname, "../..")

type Step = { name?: string; uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, unknown>; if?: string }
type Job = { "runs-on"?: string; needs?: string | string[]; steps?: Step[]; if?: string; "timeout-minutes"?: number }
type Workflow = { name?: string; on?: Record<string, unknown>; permissions?: unknown; jobs?: Record<string, Job> }

function readWorkflow(relative: string): { text: string; workflow: Workflow } {
  const file = path.join(REPO_ROOT, relative)
  assert.ok(existsSync(file), `${relative} is missing`)
  const text = readFileSync(file, "utf8")
  return { text, workflow: parse(text) as Workflow }
}

function allSteps(workflow: Workflow): Step[] {
  return Object.values(workflow.jobs ?? {}).flatMap((job) => job.steps ?? [])
}

function runSurface(job: Job | undefined): string {
  return (job?.steps ?? []).map((step) => step.run ?? "").join("\n")
}

function needsOf(job: Job | undefined): string[] {
  const needs = job?.needs
  if (!needs) return []
  return Array.isArray(needs) ? needs : [needs]
}

const NEW_WORKFLOWS = [
  ".github/workflows/codevalanche-security-audit.yml",
  ".github/workflows/codevalanche-evals.yml",
] as const

for (const relative of [...NEW_WORKFLOWS, ".github/workflows/release.yml"]) {
  test(`${relative} pins every action by SHA, reads only, and never persists the checkout token`, () => {
    const { workflow } = readWorkflow(relative)
    assert.deepEqual(workflow.permissions, { contents: "read" }, "workflow-level permissions must be read-only")
    for (const step of allSteps(workflow)) {
      if (!step.uses) continue
      assert.match(step.uses, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/u, `${step.uses} is not pinned to a full commit SHA`)
      if (step.uses.startsWith("actions/checkout@")) {
        assert.equal(step.with?.["persist-credentials"], false, "checkout must not persist the token")
      }
    }
  })
}

test("release.yml runs the full suite before the build, for the Radovar-com org", () => {
  const { text, workflow } = readWorkflow(".github/workflows/release.yml")
  assert.ok(workflow.on && "workflow_dispatch" in workflow.on, "release stays manual")
  assert.equal(Object.keys(workflow.on ?? {}).length, 1, "release may only be dispatched by hand")

  const jobs = workflow.jobs ?? {}
  const build = jobs["release-candidate"]
  assert.ok(build, "the release-candidate job is gone")
  const gates = needsOf(build)
  for (const gate of ["release-org-guard", "full-quality", "full-regression", "full-codevalanche-v2", "full-rust-fleet"]) {
    assert.ok(gates.includes(gate), `release-candidate does not wait for ${gate}`)
    assert.ok(jobs[gate], `gate job ${gate} is missing`)
  }

  const requiredSuites = {
    "full-quality": ["typecheck", "lint", "verify:shared-ui"],
    "full-regression": ["regression"],
    "full-codevalanche-v2": ["test:codevalanche-v2"],
    "full-rust-fleet": ["rust:fleet"],
  }
  for (const [job, suites] of Object.entries(requiredSuites)) {
    const commands = runSurface(jobs[job]).split(/\r?\n/u).map((line) => line.trim())
    for (const suite of suites) {
      assert.ok(commands.includes(`npm run verifica:schimbarea -- --suita ${suite}`), `${job} must run ${suite}`)
    }
  }

  // Each gate job is cheap to reject from a wrong org: the guard runs first.
  for (const gate of ["full-quality", "full-regression", "full-codevalanche-v2", "full-rust-fleet"]) {
    assert.ok(needsOf(jobs[gate]).includes("release-org-guard"), `${gate} must wait for the org guard`)
  }
  assert.match(runSurface(jobs["release-org-guard"]), /Radovar-com/u)

  // Publishing and signing stay manual and offline: no secrets, no publish verbs, no key material.
  assert.doesNotMatch(text, /\$\{\{\s*secrets\./u, "the release workflow must not read any secret")
  assert.doesNotMatch(text, /publish:public|gh release|npm publish|wrangler|supabase/u)
  assert.doesNotMatch(text, /PRIVATE[_-]?KEY|FEED[_-]?KEY|SIGNING[_-]?KEY/iu)
})

test("Dependabot watches npm, every committed Cargo.lock and the GitHub Actions", () => {
  const file = path.join(REPO_ROOT, ".github/dependabot.yml")
  assert.ok(existsSync(file), ".github/dependabot.yml is missing")
  const config = parse(readFileSync(file, "utf8")) as {
    version: number
    updates: Array<{ "package-ecosystem": string; directory?: string; directories?: string[]; schedule?: { interval?: string } }>
  }
  assert.equal(config.version, 2)
  const byEcosystem = (name: string) => config.updates.filter((entry) => entry["package-ecosystem"] === name)
  const dirsOf = (name: string) => byEcosystem(name).flatMap((entry) => entry.directories ?? (entry.directory ? [entry.directory] : []))

  assert.ok(dirsOf("npm").includes("/"), "the root npm lockfile is not watched")
  assert.ok(dirsOf("github-actions").includes("/"), "GitHub Actions are not watched")

  const lockfiles = execFileSync("git", ["ls-files", "--", "*Cargo.lock"], { cwd: REPO_ROOT, encoding: "utf8" })
    .split(/\r?\n/u)
    .filter(Boolean)
    .filter((file) => path.posix.basename(file) === "Cargo.lock")
    .filter((file) => !file.startsWith("tests/") && !file.startsWith("teste/"))
  const desktopLocks = lockfiles.filter((file) => file.startsWith("desktop/"))
  assert.deepEqual(desktopLocks.sort(), [
    "desktop/native/rust/Cargo.lock",
    "desktop/src-tauri-macos-staging/Cargo.lock",
    "desktop/src-tauri/Cargo.lock",
  ].sort())
  const cargoDirs = new Set(dirsOf("cargo"))
  assert.ok(cargoDirs.has("/teste/fixtures/missions-cli"), "the separately locked Missions CLI fixture is watched")
  assert.deepEqual([...cargoDirs].filter((dir) => dir.startsWith("/desktop/")).sort(),
    desktopLocks.map((file) => `/${path.posix.dirname(file)}`).sort())
  for (const lockfile of lockfiles) {
    const dir = `/${path.posix.dirname(lockfile)}`
    assert.ok(cargoDirs.has(dir), `Dependabot does not watch ${dir} (${lockfile})`)
  }
  for (const entry of config.updates) {
    assert.ok(entry.schedule?.interval, `${entry["package-ecosystem"]} has no schedule`)
  }
})

test("npm audit and cargo-audit run in CI over every lockfile", () => {
  const { workflow } = readWorkflow(".github/workflows/codevalanche-security-audit.yml")
  assert.ok(workflow.on && "schedule" in workflow.on, "the audit must also run on a schedule")
  const jobs = workflow.jobs ?? {}
  assert.match(runSurface(jobs["npm-audit"]), /npm audit/u)
  const cargo = runSurface(jobs["cargo-audit"])
  assert.match(cargo, /cargo install cargo-audit --locked --version \d+\.\d+\.\d+/u, "cargo-audit must be version-pinned")
  assert.match(cargo, /git ls-files[^\n]*Cargo\.lock/u, "cargo-audit must discover every lockfile")
  assert.match(cargo, /cargo audit[^\n]*--file/u)
})

test("the eval set runs when the model list or a CLI pin changes, with simulated providers only", () => {
  const { text, workflow } = readWorkflow(".github/workflows/codevalanche-evals.yml")
  const on = workflow.on as { pull_request?: { paths?: string[] }; push?: { paths?: string[] }; workflow_dispatch?: unknown }
  assert.ok(on.workflow_dispatch !== undefined)
  const watched = [...(on.pull_request?.paths ?? []), ...(on.push?.paths ?? [])]
  for (const trigger of [
    "lib/ai/codevalancheHarnessRegistry.ts",
    "lib/ai/codevalancheHarnessModelMinimumCliVersion.ts",
    "lib/desktop/codevalancheDesktopProviderCatalog.ts",
    "lib/desktop/codevalancheDesktopCodexCliCliPin.ts",
    "desktop/native/rust/codevalanche-cli-update/qualified-cli-pins.json",
    "scripts/ci/evals/**",
  ]) {
    assert.ok(watched.includes(trigger), `the eval workflow does not watch ${trigger}`)
    if (!trigger.includes("*")) assert.ok(existsSync(path.join(REPO_ROOT, trigger)), `${trigger} no longer exists`)
  }
  assert.match(text, /scripts\/ci\/run-codevalanche-evals\.mjs/u)
  assert.match(runSurface(workflow.jobs?.["evals-fake"]), /--mode fake/u)
  assert.deepEqual(Object.keys(workflow.jobs ?? {}), ["evals-fake"])
  assert.doesNotMatch(text, /--mode live|secrets\.|upload-artifact/u)
})

const SIGNPATH_WORKFLOW = "codevalanche-windows-signpath.yml"
const HEALTH_WORKFLOW = "codevalanche-external-health.yml"

function signpathWorkflowWithoutItsAllowances(text: string) {
  const uploads = text.match(/uses: actions\/upload-artifact@[0-9a-f]{40}/gu) ?? []
  assert.equal(uploads.length, 2, "the SignPath workflow uploads the unsigned and the signed installer only")
  const secrets = text.match(/secrets\s*[.\[][^\r\n]*/gu) ?? []
  assert.deepEqual(secrets, ["secrets.SIGNPATH_API_TOKEN }}"], "the SignPath workflow reads only the SignPath token")
  return text
    .replace(/uses: actions\/upload-artifact@[0-9a-f]{40}/gu, "uses: allowed")
    .replace(/secrets\.SIGNPATH_API_TOKEN/gu, "allowed")
}

test("workflows have no production credentials, upload steps or write permissions", () => {
  const names = readdirSync(path.join(REPO_ROOT, ".github/workflows")).filter(name => /\.ya?ml$/u.test(name))
  for (const name of names) {
    const { text: rawText, workflow } = readWorkflow(".github/workflows/" + name)
    assert.deepEqual(workflow.permissions, { contents: "read" }, name)
    // The SignPath workflow is the one exception: it uploads the installer it
    // builds as an artifact and hands SignPath its own API token. Nothing else.
    const text = name === SIGNPATH_WORKFLOW ? signpathWorkflowWithoutItsAllowances(rawText)
      // Only this one may ask the public addresses; everything else is refused to it too.
      : name === HEALTH_WORKFLOW ? rawText.replace("codevalanche-external-health-check.mjs", "allowed") : rawText
    assert.doesNotMatch(text, /:\s*write\b|secrets\s*[.\[]|upload-artifact|download-artifact|gh release|git push|--publish\b|--mode live|external-health-check|actions\/workflows\/[^\n]*\/enable/iu, name)
    for (const step of allSteps(workflow)) {
      if (!step.uses) continue
      assert.match(step.uses, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/u, name)
      if (step.uses.startsWith("actions/checkout@")) assert.equal(step.with?.["persist-credentials"], false, name)
    }
  }
})

test("external monitoring asks only the download page and the feed the app reads", () => {
  const { workflow } = readWorkflow(".github/workflows/" + HEALTH_WORKFLOW)
  assert.deepEqual(Object.keys(workflow.on as object), ["schedule", "workflow_dispatch"])
  assert.deepEqual(Object.keys(workflow.jobs ?? {}), ["external-health"])
  const product = readFileSync(path.join(REPO_ROOT, "desktop/src-tauri/src/sidecar.rs"), "utf8")
  const feed = product.match(/"([^"\s]+\/codevalanche-desktop-update-feed-stable\.json)"/u)?.[1]
  assert.ok(feed, "the app names its stable feed")
  const environments = allSteps(workflow).map(step => (step as { env?: Record<string, string> }).env).filter(Boolean)
  assert.deepEqual(environments, [{ CODEVALANCHE_HEALTH_DOWNLOAD_URL: "https://codevalanche.com/", CODEVALANCHE_HEALTH_FEED_URL: feed }])
})

test("status reports omit endpoint addresses", async () => {
  const { runHealthCheck } = await import("../../scripts/ci/codevalanche-external-health-check.mjs")
  const env = {
    CODEVALANCHE_HEALTH_ACCOUNTS_URL: "https://local.example.invalid/path",
    CODEVALANCHE_HEALTH_RELAY_URL: "https://local.example.invalid/?value=sample",
    CODEVALANCHE_HEALTH_DOWNLOAD_URL: "https://local.example.invalid/#sample",
    CODEVALANCHE_HEALTH_FEED_URL: "https://local.example.invalid/file.json",
  }
  const seen: string[] = []
  const result = await runHealthCheck({ env, fetchImpl: async (url: string) => {
    seen.push(url)
    if (url.endsWith("file.json")) throw Error("local.example.invalid")
    return new Response("ok", { status: 200 })
  } })
  assert.ok(seen.length > 0 && seen.every(url => !/[?#]/u.test(url)))
  assert.doesNotMatch(JSON.stringify(result), /local\.example\.invalid|sample/u)
})
