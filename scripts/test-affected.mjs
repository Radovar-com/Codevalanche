import { execFileSync, spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { isBuiltin } from "node:module"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

import { enumerateCodevalancheProductTests, isCodevalancheProductTestPath } from "./codevalanche-product-test-inventory.mjs"
import { readCensus } from "./super-regression/lib/census.mjs"
import { buildUncoveredPlaywrightSpecEnvironment, createUncoveredPlaywrightRunId } from "./test-uncovered-playwright.mjs"
import {
  captureTestFileIdentities, captureTestRunSourceAfter, collectTestRunSource, createTestRunReceipt,
  describeTestExecution, parseTapCounters, prepareNodeAssertionObservation, readNodeAssertionObservation,
  recordTestExecution, testRunSourceStability, writeTestRunReceipt,
} from "./super-regression/lib/exec.mjs"

const SHA = /^[a-f0-9]{40}$/u
const DIGEST = /^[a-f0-9]{64}$/u
const SOURCE = /\.[cm]?[jt]sx?$/u
const BROWSER = /\.spec\.[cm]?[jt]sx?$/u
const SPECIAL = "tests/automations/codevalanche-desktop-automation-form-permission.test.mts"
const NODE_FLAGS = Object.freeze([
  "--experimental-strip-types", "--experimental-specifier-resolution=node",
  "--experimental-test-module-mocks", "--import", "./scripts/prepare-contained-fs-test-probe.mjs",
  "--test", "--test-concurrency=1", "--test-timeout=180000",
])
const digest = (value) => createHash("sha256").update(value).digest("hex")
const record = (value) => Boolean(value && typeof value === "object" && !Array.isArray(value))

function normalize(file) {
  if (typeof file !== "string") throw new Error("Changed paths must be strings")
  const relative = file.replaceAll("\\", "/").replace(/^\.\//u, "")
  if (!relative || path.posix.isAbsolute(relative) || path.win32.isAbsolute(file)
    || relative.split("/").some((part) => !part || part === "." || part === "..") || relative.includes("\0")) {
    throw new Error(`Invalid changed path: ${file}`)
  }
  return relative
}

function isGlobal(file) {
  return file === "package.json" || /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|bun\.lockb?)$/u.test(file)
    || file.startsWith("scripts/") || file.startsWith(".github/") || file.startsWith(".superpowers/")
    || file.startsWith("tests/_helpers/") || file.startsWith("tests/super-regression/manifest/")
    || /(?:^|\/)(?:config|schemas?|infrastructure)\//u.test(file)
    || /(?:^|\/)(?:[^/]+\.config\.[^/]+|tsconfig(?:\.[^/]*)?\.json)$/u.test(file)
    || /\.(?:jsonc?|ya?ml|toml|lock|sql|proto)$/u.test(file)
}

const documentation = (file) => /^docs\/.+\.(?:md|txt|rst)$/u.test(file)

/**
 * Resolve only direct literal reads in byte-verified source. This is deliberately
 * not a general source/AST extractor: aliases, dynamic reads, fs namespace imports
 * and extraction code are unknown and broaden selection. Complete labels cannot
 * replace observed read edges. No trusted legacy graph producer is assumed.
 */
function verifySourceReads(graph, identity, sourceIdentity) {
  for (const file of Object.keys(identity.inputs).filter((entry) => SOURCE.test(entry))) {
    const source = sourceIdentity.sources?.[file]
    if (typeof source !== "string" || digest(source) !== identity.inputs[file]) return { reason: "source_read_evidence_missing", file }
    if (/\b(?:createSourceFile|transpileModule|extractFunction|extractSource|parseSource)\b|\bnew\s+Function\s*\(|\bvm\s*\./u.test(source)) {
      return { reason: "source_extraction_unknown", file }
    }
    const imports = [...source.matchAll(/\bimport\s*\{\s*(readFile(?:Sync)?(?:\s*,\s*readFile(?:Sync)?)*)\s*\}\s*from\s*["']node:fs(?:\/promises)?["'];?/gu)]
    let body = source
    for (const imported of imports) body = body.replace(imported[0], "")
    if (/(?:["'](?:node:)?fs(?:\/promises)?["'])/u.test(body)) return { reason: "source_read_resolver_unknown", file }
    const reads = [...body.matchAll(/\breadFile(?:Sync)?\s*\(([^)]*)\)/gu)]
    for (const read of reads) {
      const literal = /^\s*(["'])([^"'\\\r\n]+)\1\s*(?:,|$)/u.exec(read[1])
      if (!literal) return { reason: "source_read_dynamic", file }
      let dependency
      try { dependency = normalize(literal[2]) } catch { return { reason: "source_read_dynamic", file } }
      if (!identity.inputs[dependency] || !graph[file]?.read.includes(dependency)) {
        return { reason: "source_read_edge_missing", file, dependency }
      }
      body = body.replace(read[0], "")
    }
    if (/\b(?:readFile(?:Sync)?|createReadStream)\b/u.test(body)) return { reason: "source_read_resolver_unknown", file }
  }
  return null
}

function verifyImports(graph, identity, sourceIdentity) {
  for (const file of Object.keys(identity.inputs).filter((entry) => SOURCE.test(entry))) {
    const source = sourceIdentity.sources?.[file]
    if (typeof source !== "string" || digest(source) !== identity.inputs[file]) return { reason: "import_source_evidence_missing", file }
    const syntax = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.getScriptKindFromFileName(file))
    if (syntax.parseDiagnostics.length) return { reason: "import_source_parse_unknown", file }
    let problem = null
    const check = (specifier) => {
      if (!specifier || !ts.isStringLiteralLike(specifier)) { problem = { reason: "import_target_unknown", file }; return }
      const target = specifier.text
      if (target === "node:module" || target === "module") { problem = { reason: "import_custom_resolution_unknown", file, specifier: target }; return }
      if (isBuiltin(target)) return
      // Only explicit relative source filenames have resolver-independent identity.
      // Alias, package, extensionless and custom-loader resolution stay unknown.
      if (!/^\.\.?\//u.test(target) || !SOURCE.test(target) || /[\\?#]/u.test(target)) {
        problem = { reason: "import_resolution_unknown", file, specifier: target }; return
      }
      let dependency
      try { dependency = normalize(path.posix.normalize(path.posix.join(path.posix.dirname(file), target))) } catch {
        problem = { reason: "import_resolution_unknown", file, specifier: target }; return
      }
      if (!identity.inputs[dependency]) { problem = { reason: "import_dependency_unknown", file, dependency }; return }
      if (![...(graph[file]?.rt ?? []), ...(graph[file]?.ty ?? [])].includes(dependency)) {
        problem = { reason: "import_edge_missing", file, dependency }
      }
    }
    const visit = (node) => {
      if (problem) return
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        if (node.moduleSpecifier) check(node.moduleSpecifier)
      } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
        check(node.moduleReference.expression)
      } else if (ts.isImportTypeNode(node)) {
        check(ts.isLiteralTypeNode(node.argument) ? node.argument.literal : null)
      } else if (ts.isCallExpression(node)) {
        // No computed-call or reflective loader provenance is available here.
        // Reject it rather than evaluating arbitrary keys or following aliases.
        if (ts.isElementAccessExpression(node.expression)) problem = { reason: "import_computed_loader_unknown", file }
        else if (node.expression.kind === ts.SyntaxKind.ImportKeyword) check(node.arguments[0])
        else if (ts.isIdentifier(node.expression) && node.expression.text === "require") {
          if (node.arguments.length !== 1) problem = { reason: "import_target_unknown", file }
          else check(node.arguments[0])
        } else if (ts.isIdentifier(node.expression) && /(?:register|install|setup).*(?:Import|Module|Resolver|Resolution)|^(?:registerHooks|createRequire)$/iu.test(node.expression.text)) {
          problem = { reason: "import_custom_resolution_unknown", file }
        } else if (ts.isPropertyAccessExpression(node.expression)
          && ts.isMetaProperty(node.expression.expression) && node.expression.name.text === "resolve") {
          problem = { reason: "import_custom_resolution_unknown", file }
        }
      } else if (ts.isIdentifier(node) && node.text === "require"
        && !(ts.isCallExpression(node.parent) && node.parent.expression === node)) {
        problem = { reason: "import_require_resolver_unknown", file }
      } else if (ts.isIdentifier(node) && ["module", "Reflect", "global", "globalThis"].includes(node.text)) {
        problem = { reason: "import_loader_namespace_unknown", file }
      }
      if (!problem) ts.forEachChild(node, visit)
    }
    visit(syntax)
    if (problem) return problem
  }
  return null
}

function validateGraph(graph, identity, sourceIdentity, inventory) {
  if (!record(graph)) return { reason: "graph_missing_or_malformed" }
  if (!record(identity) || identity.schema !== "codevalanche.import-graph@1") return { reason: "graph_identity_missing" }
  if (!record(sourceIdentity) || !SHA.test(identity.base) || !SHA.test(identity.tree)
    || identity.base !== sourceIdentity.base || identity.tree !== sourceIdentity.tree) return { reason: "graph_identity_mismatch" }
  if (!DIGEST.test(identity.graphDigest) || identity.graphDigest !== (sourceIdentity.graphDigest ?? digest(JSON.stringify(graph)))) {
    return { reason: "graph_digest_mismatch" }
  }
  if (!record(identity.inputs) || !record(sourceIdentity.inputs)) return { reason: "graph_inputs_missing" }
  const inputs = Object.keys(identity.inputs).sort()
  if (JSON.stringify(inputs) !== JSON.stringify(Object.keys(sourceIdentity.inputs).sort())) return { reason: "graph_input_set_stale" }
  for (const file of inputs) {
    try { if (normalize(file) !== file) return { reason: "graph_malformed", file } } catch { return { reason: "graph_malformed", file } }
    if (!DIGEST.test(identity.inputs[file]) || identity.inputs[file] !== sourceIdentity.inputs[file]) return { reason: "graph_inputs_stale", file }
  }
  if (identity.coverage?.imports !== "complete" || identity.coverage?.sourceReads !== "complete") return { reason: "graph_dependency_coverage_unknown" }
  for (const [file, edges] of Object.entries(graph)) {
    try { if (normalize(file) !== file) return { reason: "graph_malformed", file } } catch { return { reason: "graph_malformed", file } }
    if (!identity.inputs[file] || !record(edges)) return { reason: "graph_malformed", file }
    for (const kind of ["rt", "ty", "read"]) {
      if (!Array.isArray(edges[kind])) return { reason: "graph_malformed", file }
      for (const dependency of edges[kind]) {
        if (typeof dependency !== "string" || !identity.inputs[dependency]) return { reason: "graph_dependency_unknown", file }
      }
    }
  }
  if (inventory.some((file) => !Object.hasOwn(graph, file))) return { reason: "graph_test_inventory_incomplete" }
  return verifySourceReads(graph, identity, sourceIdentity) ?? verifyImports(graph, identity, sourceIdentity)
}

export function selectAffectedProductTests({ inventory, changedPaths, graph, graphIdentity, sourceIdentity }) {
  if (!Array.isArray(inventory) || inventory.some((file) => !isCodevalancheProductTestPath(file))) throw new Error("A canonical product-test inventory is required")
  const files = [...new Set(inventory)].sort()
  const live = new Set(files)
  const changed = [...new Set(changedPaths.map(normalize))].sort()
  const evidence = { changedPaths: changed, graphValidated: false, selectedByPath: {} }
  const broad = (reason, detail = {}) => ({ mode: "broad", reason, files, evidence: { ...evidence, ...detail } })
  if (!changed.length) return { mode: "targeted", reason: "no_changes", files: [], evidence }
  if (changed.some(isGlobal)) return broad("global_change")
  if (changed.every((file) => live.has(file))) return { mode: "targeted", reason: "changed_tests", files: changed, evidence }
  const invalid = validateGraph(graph, graphIdentity, sourceIdentity, files)
  if (invalid) return broad(invalid.reason, { graphProblem: invalid })
  evidence.graphValidated = true
  const dependents = new Map()
  for (const [file, edges] of Object.entries(graph)) {
    for (const dependency of [...edges.rt, ...edges.ty, ...edges.read]) {
      if (!dependents.has(dependency)) dependents.set(dependency, new Set())
      dependents.get(dependency).add(file)
    }
  }
  const selected = new Set()
  for (const file of changed) {
    if (!sourceIdentity.inputs[file]) return broad("changed_path_missing_or_deleted", { unknownPath: file })
    if (!Object.hasOwn(graph, file) && !documentation(file)) return broad("changed_path_unknown", { unknownPath: file })
    const readers = new Set(live.has(file) ? [file] : [])
    const seen = new Set([file])
    const queue = [file]
    for (let index = 0; index < queue.length; index++) {
      for (const reader of dependents.get(queue[index]) ?? []) {
        if (seen.has(reader)) continue
        seen.add(reader)
        queue.push(reader)
        if (live.has(reader)) readers.add(reader)
      }
    }
    if (!readers.size && !documentation(file)) return broad("source_without_test_readers", { unknownPath: file })
    // Runtime-free docs require a validated complete graph and no runtime reader.
    if (!readers.size && seen.size > 1) return broad("documentation_runtime_impact_unknown", { unknownPath: file })
    evidence.selectedByPath[file] = [...readers].sort()
    for (const reader of readers) selected.add(reader)
  }
  return { mode: "targeted", reason: selected.size ? "graph_readers" : "no_tests_required", files: [...selected].sort(), evidence }
}

export function buildAffectedProductTestInvocations(files, { census, nodeExecutable = process.execPath, root = process.cwd() } = {}) {
  const invocations = []
  const node = files.filter((file) => !BROWSER.test(file))
  let batch = []
  let chars = NODE_FLAGS.join(" ").length
  const addNode = (tests, preserveSymlinks = false) => {
    if (tests.length) invocations.push({ kind: "node", command: nodeExecutable, args: [...NODE_FLAGS, ...tests], files: tests, cwd: root, preserveSymlinks, timeout: 30 * 60_000 })
  }
  for (const file of node.filter((entry) => entry !== SPECIAL)) {
    if (chars + file.length > 6000 && batch.length) { addNode(batch); batch = []; chars = NODE_FLAGS.join(" ").length }
    batch.push(file)
    chars += file.length + 1
  }
  addNode(batch)
  if (node.includes(SPECIAL)) addNode([SPECIAL], true)
  const claimed = new Map()
  let complementOrdinal = 0
  for (const file of files.filter((entry) => BROWSER.test(entry))) {
    if (!census) throw new Error("Browser selection requires the current lane census")
    const routes = census.browserLaneByFile.get(file) ?? []
    if (routes.length) {
      const route = [...routes].sort((a, b) => a.lane.localeCompare(b.lane))[0]
      if (!claimed.has(route.lane)) claimed.set(route.lane, { ...route, files: [] })
      claimed.get(route.lane).files.push(file)
    } else {
      if ((!census.darkSet.has(file) && !census.complementBrowserFiles?.has(file)) || !file.startsWith("tests/e2e/")) throw new Error(`No verified browser lane/config for ${file}`)
      const stem = path.basename(file).replace(BROWSER, "")
      const output = `scratchpad/test-affected/${String(++complementOrdinal).padStart(3, "0")}-${stem}`
      invocations.push({ kind: "playwright", lane: "test:uncovered:playwright", config: "playwright.config.ts", files: [file], command: nodeExecutable, output,
        args: [path.join(root, "scripts/run-playwright-exact.mjs"), "--config", "playwright.config.ts", "--spec", file, "--workers", "1", "--output", output], cwd: root })
    }
  }
  for (const route of claimed.values()) {
    invocations.push({ kind: "playwright", lane: route.lane, config: route.config, files: route.files,
      command: process.platform === "win32" ? "npm.cmd" : "npm", args: ["run", route.lane], cwd: root, shell: process.platform === "win32" })
  }
  return invocations
}

export function runAffectedProductTests(plan, {
  spawnSyncImpl = spawnSync, env = process.env, runId = `${createUncoveredPlaywrightRunId()}-${randomUUID()}`,
  receiptPath = null, write = (value) => process.stdout.write(value),
  observeDomConditions = false,
  observeTestOutcomes = false,
} = {}) {
  const files = plan.files ?? [...new Set(plan.invocations.flatMap((entry) => entry.files))]
  const root = plan.invocations[0]?.cwd ?? process.cwd()
  if (plan.invocations.some((entry) => path.resolve(entry.cwd) !== path.resolve(root))) throw new Error("one affected receipt requires one source root")
  const source = collectTestRunSource({ root, base: plan.source?.base ?? null, inputPaths: files })
  const results = []
  let failed = false
  for (const invocation of plan.invocations) {
    let childEnv = { ...env }
    delete childEnv.NODE_TEST_CONTEXT
    if (childEnv.NODE_OPTIONS) childEnv.NODE_OPTIONS = childEnv.NODE_OPTIONS.replace(/--preserve-symlinks\b/gu, "").trim()
    if (invocation.preserveSymlinks) childEnv.NODE_OPTIONS = `${childEnv.NODE_OPTIONS ?? ""} --preserve-symlinks`.trim()
    if (invocation.lane === "test:uncovered:playwright") childEnv = buildUncoveredPlaywrightSpecEnvironment(invocation, { env: childEnv, runId })
    const observation = invocation.kind === "node"
      ? prepareNodeAssertionObservation(["--test-reporter=tap", ...invocation.args], childEnv, { observeDomConditions, observeTestOutcomes }) : null
    const args = observation?.args ?? invocation.args
    childEnv = observation?.env ?? childEnv
    // npm named lanes do not list selected files in their argv. Their exit code
    // is useful, but this receipt cannot invent case/file binding for that lane.
    const commandFiles = invocation.kind === "node" || invocation.output ? invocation.files : []
    const fileIdentities = captureTestFileIdentities(commandFiles, root)
    const startedAt = new Date().toISOString()
    let child
    try {
      child = spawnSyncImpl(invocation.command, args, {
        cwd: invocation.cwd, env: childEnv, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024, timeout: invocation.timeout, shell: invocation.shell, windowsHide: true,
      })
    } catch (error) { child = { status: null, error } }
    const endedAt = new Date().toISOString()
    const output = `${child.stdout ?? ""}${child.stderr ?? ""}`
    if (output) write(output)
    let asserted = { cases: [], assertionCount: null, artifactPaths: [] }
    if (observation) {
      try { asserted = readNodeAssertionObservation(observation.directory, parseTapCounters(output), invocation.files, { observeTestOutcomes }) } catch { /* absent proof stays unknown */ }
    }
    const artifactPaths = [...asserted.artifactPaths]
    if (receiptPath) {
      const directory = path.join(root, "scratchpad", "test-affected", runId)
      fs.mkdirSync(directory, { recursive: true })
      const originalLog = path.join(directory, `${String(results.length + 1).padStart(3, "0")}-${createHash("sha256").update(JSON.stringify([startedAt, args])).digest("hex").slice(0, 16)}.log`)
      fs.writeFileSync(originalLog, output, { flag: "wx" })
      artifactPaths.push(originalLog)
    }
    const execution = recordTestExecution({
      files: commandFiles, command: invocation.command, args, cwd: root, env: childEnv, child,
      startedAt, endedAt, output, outputTruncated: child.error?.code === "ENOBUFS",
      attribution: "aggregate", fileIdentities, cases: asserted.cases, assertionCount: asserted.assertionCount,
      assertionKind: observation ? "node-builtin-methods" : "none",
      domConditionCallCount: asserted.domConditionCallCount ?? (observeDomConditions ? null : 0),
      domObservation: asserted.domObservation ?? observation?.fallbackDomObservation,
      testOutcomes: asserted.testOutcomes ?? null,
    })
    results.push({ execution, artifactPaths })
    if (child.error || child.signal || child.status !== 0) failed = true
    if (observation && describeTestExecution(execution) !== "passed") failed = true
  }
  const sourceAfter = captureTestRunSourceAfter(source)
  if (testRunSourceStability(source, sourceAfter) !== true) failed = true
  if (receiptPath) {
    const receipt = createTestRunReceipt({ source, sourceAfter, selection: {
      mode: plan.mode ?? "requested", reason: plan.reason ?? "requested affected test invocations", plannedFiles: files, requireAssertions: true,
    }, results })
    writeTestRunReceipt(receiptPath, receipt)
    if (receipt.verdict !== "passed") failed = true
  }
  return failed ? 1 : 0
}

function loadGraph(root, base, git, inventory) {
  const sourceIdentity = { base, commit: git("rev-parse", "HEAD"), tree: git("rev-parse", "HEAD^{tree}"), inputs: {}, sources: {} }
  try {
    const common = path.resolve(root, git("rev-parse", "--git-common-dir"))
    const directory = path.join(path.dirname(path.dirname(common)), "_audit", "mandat-2a", `graph-${base.slice(0, 9)}`)
    if (!fs.existsSync(path.join(directory, "READY"))) return { graph: null, sourceIdentity }
    const raw = fs.readFileSync(path.join(directory, "DC", "edges.json"), "utf8")
    const graph = JSON.parse(raw)
    const graphIdentity = JSON.parse(fs.readFileSync(path.join(directory, "identity.json"), "utf8"))
    sourceIdentity.graphDigest = digest(raw)
    // This is the independent SOURCE byte manifest. Tests are selected only from
    // enumerateCodevalancheProductTests, never from this Git listing.
    const entries = git("ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0").filter(Boolean)
    for (const file of [...new Set([...entries, ...inventory])].sort()) {
      const absolute = path.join(root, normalize(file))
      try {
        if (!fs.lstatSync(absolute).isFile()) { sourceIdentity.inputs[file] = null; continue }
        const bytes = fs.readFileSync(absolute)
        sourceIdentity.inputs[file] = digest(bytes)
        if (SOURCE.test(file)) sourceIdentity.sources[file] = bytes.toString("utf8")
      } catch { sourceIdentity.inputs[file] = null }
    }
    return { graph, graphIdentity, sourceIdentity }
  } catch {
    return { graph: null, sourceIdentity }
  }
}

export function main(argv = process.argv.slice(2)) {
  const root = process.cwd()
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim()
  const options = { base: "", changed: [], list: false, plan: false, json: false, receipt: null, observeDomConditions: false, observeTestOutcomes: false }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === "--base" || arg === "--changed" || arg === "--receipt") {
      const value = argv[++index]
      if (!value || value.startsWith("--")) throw new Error(`${arg} requires a value`)
      if (arg === "--base") options.base = value
      else if (arg === "--receipt") {
        if (options.receipt) throw new Error("--receipt requires one path")
        options.receipt = value
      }
      else options.changed.push(value)
    } else if (arg === "--list") options.list = true
    else if (arg === "--observe-dom-conditions") options.observeDomConditions = true
    else if (arg === "--observe-test-outcomes") options.observeTestOutcomes = true
    else if (arg === "--plan") options.plan = true
    else if (arg === "--json") options.json = true
    else throw new Error(`Unknown test:affected option: ${arg}`)
  }
  if (options.plan && !options.json) throw new Error("--plan requires --json")
  if (options.receipt && (options.plan || options.list)) throw new Error("--receipt requires execution")
  if (options.observeDomConditions && (options.plan || options.list)) throw new Error("--observe-dom-conditions requires execution")
  if (options.observeTestOutcomes && (options.plan || options.list)) throw new Error("--observe-test-outcomes requires execution")
  if (options.json && !options.plan && !options.list) throw new Error("--json requires --plan or --list")
  const base = options.base || git("merge-base", "HEAD", "main")
  if (!SHA.test(base) || git("rev-parse", `${base}^{commit}`) !== base) throw new Error("test:affected requires one exact Git base SHA")
  // --no-renames preserves both the old and new path, including deletions.
  const changedPaths = options.changed.length ? options.changed : [
    ...git("diff", "--no-renames", "--name-only", "-z", base, "--").split("\0"),
    ...git("ls-files", "--others", "--exclude-standard", "-z").split("\0"),
  ].filter(Boolean)
  const inventory = enumerateCodevalancheProductTests(root)
  const identities = loadGraph(root, base, git, inventory)
  const selection = selectAffectedProductTests({ inventory, changedPaths, ...identities })
  if (options.list) { process.stdout.write(`${JSON.stringify(selection.files)}\n`); return 0 }
  const census = selection.files.some((file) => BROWSER.test(file)) ? readCensus({ root }) : undefined
  const plan = { ...selection, source: { base, commit: identities.sourceIdentity.commit, tree: identities.sourceIdentity.tree },
    inventoryDigest: digest(JSON.stringify(inventory)), invocations: buildAffectedProductTestInvocations(selection.files, { census, root }),
    execution: { status: "not-run", completed: false } }
  if (options.plan) { process.stdout.write(`${JSON.stringify(plan)}\n`); return 0 }
  process.stdout.write(`test:affected selected ${selection.files.length} test file(s) from ${selection.evidence.changedPaths.length} changed path(s): ${selection.mode} (${selection.reason})\n`)
  if (!selection.files.length && !["no_changes", "no_tests_required"].includes(selection.reason)) throw new Error("Unknown impact has no runnable product tests; execution is not complete")
  return runAffectedProductTests(plan, { receiptPath: options.receipt, observeDomConditions: options.observeDomConditions, observeTestOutcomes: options.observeTestOutcomes })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main() } catch (error) {
    process.stderr.write(`test:affected: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 2
  }
}
