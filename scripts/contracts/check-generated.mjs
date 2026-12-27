// Compare every generated contract with what its generator produces now.
// The checked-in files are the frozen expectation: nothing is regenerated in
// place, so a Rust change without its TypeScript side cannot pass unnoticed.
import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { availableParallelism, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { getEnvironment } from "../../lib/config/environment.ts"

const root = fileURLToPath(new URL("../../", import.meta.url))
const folder = "scripts/contracts/"
const generatedRoot = "lib/generated/contracts/"
const capture = pathToFileURL(resolve(root, folder, "capture-generated.mjs")).href
const text = file => readFileSync(resolve(root, file), "utf8").replaceAll("\r", "")

// These start Cargo themselves, so they stay separate steps.
const separate = ["generate-host-api-contracts.mjs", "generate-rust-boundaries.mjs"]
// Without a compiled export these have nothing to render from.
const onlyCompiled = new Set(["artifact-replies", "composer-prediction", "conversation-http", "desktop-information",
  "message-reactions", "page-owner-replies", "panel-reads", "preview-replies", "project-results", "review-replies",
  "studio-configuration", "tab-replies"].map(name => "generate-" + name + ".mjs"))
const options = { "generate-automation-reads.mjs": ["--write"] }

// Files written from a compiled export. Each entry names the text that proves
// the comparison is linked, and the file it has to be linked in.
const link = (marker, file = folder + "native-reply-exports.mjs") => ({ marker, file })
const hostApi = '"scripts/contracts/generate-host-api-contracts.mjs", "--check"'
export const compiledOutputs = {
  "automation-delivery/": link("generate-rust-boundaries.mjs', '--check'", "scripts/disciplina/poarta.mjs"),
  "desktop-host/appearance.ts": link('"appearance"'),
  "desktop-host/selection.ts": link('"selection"'),
  "desktop-host/tab-replies.ts": link('"tab-replies"'),
  "host-api-capabilities/": link('"--profile", "capabilities"'),
  "host-api-selected/": link(hostApi, "tests/adapters/codevalanche-host-api-selected-contracts.test.mts"),
  "host-api/": link("generate-host-api-contracts.mjs"),
  "native-voice.ts": link("render-voice-replies", folder + "check-agent-actions.mjs"),
  "workspace-routes/artifact-replies.ts": link('"artifact-replies"'),
  "workspace-routes/composer-prediction.ts": link('"composer-prediction"'),
  "workspace-routes/conversation-http.ts": link('"generate-conversation-http"', folder + "check-agent-actions.mjs"),
  "workspace-routes/desktop-information-routes.ts": link('"desktop-information"'),
  "workspace-routes/desktop-information.ts": link('"desktop-information"'),
  "workspace-routes/file-snapshot-replies.ts": link("--file-replies-from-stdin", folder + "check-agent-actions.mjs"),
  "workspace-routes/harness-command-wire.ts": link("--wire-from-stdin"),
  "workspace-routes/local-server-reads.json": link('"local-server-reads"'),
  "workspace-routes/message-reactions.ts": link("verifyReactionExport", folder + "check-agent-actions.mjs"),
  "workspace-routes/owner-approvals.rows.json": link('"owner-approvals"'),
  "workspace-routes/page-owner-replies.ts": link('"page-owner-replies"'),
  "workspace-routes/panel-reads.json": link('"panel-reads"'),
  "workspace-routes/panel-reads.ts": link('"panel-reads"'),
  "workspace-routes/plugin-reads.json": link("--plugins-from-stdin"),
  "workspace-routes/preview-replies.ts": link('"preview-replies"'),
  "workspace-routes/project-settings.json": link("public_project_settings_and_owner_receipt_match_studio", folder + "check-agent-actions.mjs"),
  "workspace-routes/publish-results.ts": link('"project-results"'),
  "workspace-routes/review-panel-replies.ts": link("--compare-search-from-stdin"),
  "workspace-routes/review-replies.ts": link('"review-replies"'),
  "workspace-routes/search-fold.ts": link("renderSearchFold(fold)", folder + "check-agent-actions.mjs"),
  "workspace-routes/search-replies.ts": link("--compare-search-from-stdin"),
  "workspace-routes/studio-configuration.ts": link('"studio-configuration"'),
}

export function generatorPlan(names = readdirSync(resolve(root, folder))) {
  const all = names.filter(name => /^generate-.+\.m[jt]s$|^workspace-routes-gen\.mjs$/u.test(name)).sort()
  for (const name of [...separate, ...onlyCompiled]) {
    if (!all.includes(name)) throw new Error("listed generator no longer exists: " + name)
  }
  return all.filter(name => !separate.includes(name) && !onlyCompiled.has(name))
}

function render(name, input, work, index) {
  const report = join(work, String(index))
  writeFileSync(report, input)
  const args = ["--import", capture, folder + name, ...(options[name] ?? []), report]
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, args, {
      cwd: root, env: { ...getEnvironment(), NODE_OPTIONS: "" }, windowsHide: true, timeout: 120000,
      stdio: ["ignore", "ignore", "pipe"],
    })
    let log = ""
    child.stderr.on("data", part => { log += part })
    child.on("error", fail)
    child.on("close", code => {
      const cause = log.split(/\r?\n/u).find(line => /^\w*Error\b/u.test(line)) ?? "exit=" + code
      done(code === 0 ? { name, ...JSON.parse(readFileSync(report, "utf8")) } : { name, error: cause.slice(0, 300) })
    })
  })
}

// `changed` maps a repository path to replacement text for this run only.
export async function checkGenerated({ names = generatorPlan(), changed = {} } = {}) {
  const work = mkdtempSync(join(tmpdir(), "cv-generated-"))
  const problems = [], produced = new Set(), sources = new Map(), queue = [...names.entries()], input = JSON.stringify(changed)
  try {
    await Promise.all(Array.from({ length: Math.min(4, availableParallelism()) }, async () => {
      for (let job = queue.shift(); job; job = queue.shift()) {
        const [index, name] = job
        const { written: files, read, error } = await render(name, input, work, index)
        if (error) {
          problems.push({ generator: name, file: null, reason: error })
          continue
        }
        sources.set(name, { read, files: Object.keys(files) })
        if (!Object.keys(files).length) problems.push({ generator: name, file: null, reason: "wrote nothing" })
        for (const [file, content] of Object.entries(files)) {
          produced.add(file)
          let saved = null
          try { saved = text(file) } catch { /* reported as a missing file below */ }
          if (saved !== content.replaceAll("\r", "")) {
            problems.push({ generator: name, file, reason: saved === null ? "missing file" : "differs from its Rust owner" })
          }
        }
      }
    }))
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
  return { problems, produced, sources }
}

const generatedFiles = () => readdirSync(resolve(root, generatedRoot), { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile())
  .map(entry => join(entry.parentPath, entry.name).replaceAll("\\", "/").split(generatedRoot)[1])
  .sort()

// A generated file that nobody compares is as good as written by hand.
export function unownedFiles(produced, { files = generatedFiles(), read = text } = {}) {
  return files.filter(file => !produced.has(generatedRoot + file)).flatMap(file => {
    const owner = Object.entries(compiledOutputs).find(([path]) => path.endsWith("/") ? file.startsWith(path) : file === path)
    if (!owner) return [{ generator: null, file: generatedRoot + file, reason: "no generator" }]
    const { marker, file: linkedIn } = owner[1]
    return read(linkedIn).includes(marker) ? []
      : [{ generator: null, file: generatedRoot + file, reason: "its compiled export is not compared in " + linkedIn }]
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const names = generatorPlan()
  const { problems, produced } = await checkGenerated({ names })
  problems.push(...unownedFiles(produced))
  for (const { generator, file, reason } of problems) console.error([file, generator, reason].filter(Boolean).join(" | "))
  console.log(JSON.stringify({ ok: !problems.length, check: "generated", generators: names.length, files: produced.size, problems: problems.length }))
  if (problems.length) process.exitCode = 1
}
