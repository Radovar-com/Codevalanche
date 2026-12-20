#!/usr/bin/env node
// Runs local checks from the GitHub workflows, with bounded parallelism,
// per-step logs, and one verdict table at the end. It never builds an
// installer. Works the same from PowerShell and from a Unix shell:
//
//   npm run ci:local              shared UI, typecheck, lint, localization, fast tests
//   npm run ci:local -- --full    also audits, browser, native, harness and eval lanes
//   npm run ci:local -- --changed --base=origin/main
//   npm run ci:local -- --no-cache --jobs=2
//   npm run ci:local -- --only=typecheck,lint
//   npm run ci:local -- --keep-going   do not stop at the first failure
//
// Exit code: 0 when every step that ran passed, 1 otherwise.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")

import { changedFiles, matches, rustInput, laneImpact, laneCatalog, resolveGitCommit } from "./local-ci-inputs.mjs"
export { changedFiles, fingerprint, readCache, affectedTests } from "./local-ci-inputs.mjs"
import { executeSteps, withDependencies, runtimeVersions, testBatches } from "./local-ci-execution.mjs"
export { executeSteps, withDependencies, workerLimit, testBatches } from "./local-ci-execution.mjs"
import { EXTRA_STEPS, UNCOVERED } from "./local-ci-steps.mjs"
import { VERIFICATION_ENTRY, verificationNpmArgs } from "../testing/verification-suites.mjs"

const disciplineInputs = ["app/**", "components/**", "lib/**", "hooks/**", "desktop/**", "scripts/**", "tests/**", "teste/**", "package.json"]

export const STEPS = [
  { id: "test-organization", label: "Test organization and coverage", command: "npm run test:organization", cache: false, inputs: [...disciplineInputs, "tools/**", "cloudflare/**", "audit/ASTRA-113/**"] },
  { id: "contracts", label: "Contracts and Rust schema drift", command: "npm run test:contracts && node scripts/disciplina/gard-nou.mjs contracte", resources: ["cargo"], cache: false, inputs: ["lib/**", "app/**", "components/**", "src/**", "desktop/**", "scripts/**", "tests/**", "package*.json"] },
  { id: "design-tokens", label: "Design token regressions", command: "npm run check:design-tokens", cache: false, inputs: ["app/**", "components/**", "scripts/design-tokens/**", "scripts/disciplina/**", "audit/ASTRA-111/**"] },
  { id: "design-system", label: "Design system color, radius and hover", command: `npm run ${VERIFICATION_ENTRY} -- --suita check:design-system`, cache: false, inputs: ["app/**", "components/**", "lib/**", "web-remote/**", "scripts/design-tokens/**", "scripts/ui-guard.mjs", "tests/design-tokens/**"] },
  { id: "configuration", label: "Configuration regressions", command: "npm run check:configuration", cache: false, inputs: ["**/*.{ts,tsx,mts,mjs,cjs,js}", "scripts/**", "package.json", "audit/ASTRA-114-initial-exceptions.json"] },
  { id: "disciplina", label: "Discipline: laws, ceilings, new Rust sentences, new configuration warnings", command: "npm run disciplina", resources: ["cargo"], cache: false, inputs: disciplineInputs },
  { id: "disciplina-selftests", label: "Discipline gate self-tests", command: `npm run ${VERIFICATION_ENTRY} -- --suita test:disciplina`, deps: ["disciplina"], cache: false, inputs: disciplineInputs },
  { id: "shared-ui", label: "Shared UI source conformance", command: "npm run verify:shared-ui", inputs: ["app/**", "components/**", "lib/**", "scripts/*shared-ui*"] },
  { id: "typecheck", label: "Typecheck", command: "npm run typecheck", resources: ["next"], inputs: ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.json"] },
  { id: "lint", label: "Lint", command: "npm run lint", inputs: ["**/*.ts", "**/*.tsx", "**/*.mts", "**/*.mjs", "**/*.cjs", "scripts/run-lint.mjs", "eslint*", ".oxlint*"] },
  { id: "localization", label: "Localization keys and formats", command: "npm run test:localization", lane: "test:localization", inputs: ["lib/**", "components/**", "app/**", "tests/**/*localization*", "tests/**/*locale*", "tests/**/astra112-*", "tests/fixtures/astra112/**", "scripts/localization/**", "audit/ASTRA-112-context.json"] },
  { id: "tests", label: "Fast test lane", command: "npm test", lane: "test", deps: process.platform === "win32" ? ["windows-test-prerequisites"] : [], tools: ["cargo"], browser: true, resources: ["cargo", "browser", "next", "product-tests"] },
  { id: "v2", label: "Codevalanche V2 lane", command: "npm run test:codevalanche-v2", full: true, lane: "test:codevalanche-v2", deps: ["native-prepare"], tools: ["cargo"], resources: ["cargo", "product-tests"] },
  { id: "rust", label: "Every Rust workspace", command: "npm run rust:fleet", full: true, tools: ["cargo", "rustc"], platform: "win32", resources: ["cargo"], inputs: ["desktop/**", "tests/helpers/**", "scripts/*rust*"] },
  { id: "error-hygiene", label: "Error and logging warnings", command: "node scripts/astra110/check.mjs", cache: false, inputs: ["app/**", "lib/**", "desktop/**", "components/**", "hooks/**", "public/**", "cloudflare/**", "src/**", "data/**", "infra/**", "scripts/astra110/**"] },
  { id: "application-errors", label: "Application error regression tests", tools: ["cargo"], browser: true, resources: ["cargo", "browser", "product-tests"], command: "npm run test:application-errors", inputs: ["app/**", "lib/**", "desktop/**", "scripts/astra110/**", "tests/**/astra110*", "tests/fixtures/astra110/**"] },
  ...EXTRA_STEPS,
]

export function parseArgs(argv) {
  const options = { full: false, keepGoing: false, only: null, changed: false, noCache: false, base: "origin/main", baseOverridden: false, jobs: null }
  for (const arg of argv) {
    if (arg === "--full") options.full = true
    else if (arg === "--changed") options.changed = true
    else if (arg === "--no-cache") options.noCache = true
    else if (arg.startsWith("--base=")) {
      options.base = arg.slice(7)
      options.baseOverridden = true
      if (!options.base || options.base.startsWith("-")) throw new Error("Invalid --base reference")
    }
    else if (arg.startsWith("--jobs=")) {
      options.jobs = Number(arg.slice(7))
      if (!Number.isSafeInteger(options.jobs) || options.jobs < 1) throw new Error("--jobs must be a positive integer")
    }
    else if (arg === "--keep-going") options.keepGoing = true
    else if (arg.startsWith("--only=")) options.only = new Set(arg.slice("--only=".length).split(",").filter(Boolean))
    else if (arg === "--help" || arg === "-h") options.help = true
    else throw new Error(`Unknown option ${arg}. Use --full, --keep-going or --only=<ids>.`)
  }
  if (options.only) {
    if (options.only.size === 0) throw new Error("--only needs at least one step; empty list")
    const known = new Set(STEPS.map((step) => step.id))
    const unknown = [...options.only].filter((id) => !known.has(id))
    if (unknown.length > 0) throw new Error(`Unknown step ${unknown.join(", ")}. Known: ${[...known].join(", ")}.`)
  }
  return options
}

export function impactedSteps(files, steps = STEPS) {
  const universal = files.some(file => matches(file, ["package*.json", ".node-version", ".npmrc", "scripts/ci/run-local-ci.mjs", "scripts/ci/local-ci-*.mjs",
    "scripts/testing/doar-schimbarea.mjs", "scripts/testing/impact-*.mjs", "scripts/testing/verification-suites.*", "**/rust-toolchain*", "**/.cargo/**"]))
  return steps.filter(step => universal || files.some(file =>
    (step.lane && !/^(?:audit|docs)\//u.test(file)) ||
    rustInput(step, file) ||
    file === `.github/workflows/${step.workflow ?? "codevalanche-ci.yml"}` || matches(file, step.inputs ?? ["app/**", "components/**", "lib/**", "styles/**", "tests/**", "scripts/**", "desktop/**", "*.json", "*.ts", "*.mjs"])))
}

export function selectSteps(options, files = [], steps = STEPS) {
  const candidates = options.changed ? impactedSteps(files, steps) : steps.filter(step => options.full || options.only || !step.full)
  return candidates.filter(step => !options.only || options.only.has(step.id))
}

function formatDuration(ms) {
  const seconds = Math.round(ms / 1000)
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

export function formatTable(results, uncovered = []) {
  return [...results, ...uncovered.map(step => ({...step,status:"NERULAT",ms:0}))].map(result => {
    const verdict = result.status === "CACHED" ? "sărit, neschimbat" : result.status
    return `${verdict.padEnd(18)} ${result.id.padEnd(22)} ${formatDuration(result.ms ?? 0).padStart(8)} ${result.reason ?? ""}${result.log ? ` [${result.log}]` : ""}`
  }).join("\n")
}

function suiteCommands(root, steps) {
  const manifest = path.join(root, "package.json")
  if (!existsSync(manifest)) return steps
  const declared = JSON.parse(readFileSync(manifest, "utf8")).scripts ?? {}
  if (!Object.hasOwn(declared, VERIFICATION_ENTRY)) return steps
  return steps.map(step => {
    if (!step.command) return step
    const command = step.command.split(" && ").map(part => {
      const match = /^npm (?:run ([\w:.-]+)|(test))$/u.exec(part)
      const name = match?.[1] ?? match?.[2]
      return !name || Object.hasOwn(declared, name) ? part : ["npm", ...verificationNpmArgs(declared, name)].join(" ")
    }).join(" && ")
    return command === step.command ? step : { ...step, command }
  })
}

export async function main(argv = process.argv.slice(2), context = {}) {
  const root = context.root ?? ROOT
  const all = suiteCommands(root, context.steps ?? STEPS)
  const options = parseArgs(argv)
  if (options.help) {
    console.log("Options: --full --only=<ids> --changed --base=<ref> --no-cache --jobs=<n> --keep-going\nSteps:\n" + all.map((step) => `  ${step.id.padEnd(22)} ${step.label}${step.full ? " (--full)" : ""}`).join("\n"))
    console.log("--changed includes impacted full steps; --only intersects changed steps. An explicit --base sets the discipline baseline. Default changed base: origin/main.\nUncovered:\n" + formatTable([], UNCOVERED))
    return 0
  }
  const changedBase = options.changed ? resolveGitCommit(root, options.base) : null
  const files = changedBase ? changedFiles(root, changedBase) : []
  let steps = withDependencies(selectSteps(options, files, all), all)
  if (options.changed) {
    let plan
    steps = steps.map(step => {
      if (!step.lane) return step
      if (files.some(file => matches(file, ["package*.json", "*.json", "*.ts", ".node-version", ".npmrc", "scripts/**", ".github/**", "**/Cargo.lock", "**/Cargo.toml", "**/rust-toolchain*", "**/.cargo/**"]))) return {...step,selectionReason:"configurație sau infrastructură schimbată: suită completă"}
      if (!plan) {
        const discover = laneCatalog(root)
        const lanes = new Map(steps.filter(s => s.lane).map(s => [s.lane, discover(s.lane)]))
        const union = new Set([...lanes.values()].flatMap(l => l.tests))
        const select = laneImpact(root, union, files, !options.noCache)
        plan = name => {
          const lane = lanes.get(name)
          return lane.missing.length ? { full: lane.missing } : select(lane.tests)
        }
      }
      const { selected: tests, full } = plan(step.lane)
      if (full) return { ...step, selectionReason: "suită completă, acoperire incertă: " + full.join(", ") }
      if (!tests.length) return {...step, selectionReason:"hartă conservatoare: dependențe fără teste identificabile, rulează întreaga suită"}
      const flags = ["--experimental-strip-types", "--experimental-test-module-mocks"]
      if (step.id === "tests" || step.id === "v2") flags.push("--import", "./scripts/prepare-contained-fs-test-probe.mjs")
      const args = [...flags, "--test", "--test-concurrency=1", ...tests]
      return {...step, command:`node ${args.join(" ")}`, argvBatches:testBatches(process.execPath, [...flags, "--test", "--test-concurrency=1"], tests), selectedTests:tests, deps: (step.id === "tests" || step.id === "v2") ? [...new Set([...(step.deps ?? []), "native-prepare"])] : step.deps}
    })
  }
  steps = withDependencies(steps, all)
  if ((changedBase || options.baseOverridden) && steps.some(step => step.id === "disciplina")) {
    const disciplineBase = changedBase ?? resolveGitCommit(root, options.base)
    steps = steps.map(step => step.id === "disciplina"
      ? { ...step, command: `${step.command} -- --baza ${disciplineBase}` }
      : step)
  }
  const runtime = context.runtime ?? runtimeVersions(root)
  const results = await executeSteps({root,steps,options,runtime})
  const deferred = all.filter(step => !steps.some(selected => selected.id === step.id)).map(step => ({...step,status:"NERULAT",reason:options.changed?"neatins de diff sau exclus prin --only":"neselectat; folosiți --full sau --only",ms:0}))
  if (!context.quiet) {
    console.log("\n=== Local CI verdict")
    console.log(formatTable(results, [...deferred, ...UNCOVERED]))
    if (!steps.length) console.log("Niciun pas selectat: diff fără intrări relevante.")
  }
  const report = {
    schema: "codevalanche.local-ci-report@2",
    finishedAt: new Date().toISOString(),
    platform: runtime.platform,
    node: runtime.node,
    runtime,
    options:{...options,only:options.only?[...options.only]:null},
    changedFiles:files,
    steps:results.map(result => ({id:result.id,command:result.command??result.action,status:result.status,reason:result.reason??null,exitCode:result.code,durationMs:result.ms,log:result.log,selectedTests:result.selectedTests,selectionReason:result.selectionReason})),
    deferred:deferred.map(step=>({id:step.id,status:step.status,reason:step.reason})),
    uncovered:UNCOVERED.map(step=>({...step,status:"NERULAT"})),
  }
  const reportDir = path.join(root, "test-results")
  mkdirSync(reportDir, { recursive: true })
  writeFileSync(path.join(reportDir, "local-ci-report.json"), JSON.stringify(report, null, 2) + "\n")
  if (!context.quiet) console.log("Report: test-results/local-ci-report.json")
  return results.every(result=>["PASS","CACHED","INFO"].includes(result.status)) ? 0 : 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().then((code) => { process.exitCode = code }, (error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
