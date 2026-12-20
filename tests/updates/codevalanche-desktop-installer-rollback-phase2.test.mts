// Update rollback, phase 2 (owner decision 12 Oct 2026, "merg pe recomandarea ta").
//
// 1. No "Uninstall before installing": an existing install is never uninstalled
//    first, so an upgrade (or a reinstall) always goes through the move-aside
//    rollback, which then has a previous version to restore (P22).
// 2. A restored version says so. New builds ship the update-rollback-notice
//    sentinel and show the notice in the Studio; the installer's own MessageBox
//    is for a restored build WITHOUT the sentinel only.
// 3. The build receipt hashes every NSIS source the installer compiles from,
//    following its !include graph, and the release evidence binds that list.
//
// These are ORDER and SHAPE rules. The behaviour is proven by a real makensis
// compile and, for the two-version paths, by the install rehearsal.

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import {
  CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY,
  CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY,
  buildCodevalancheDesktopTauriNsisTemplate,
  extractPristineTauriNsisTemplate,
  readInstallerUiSource,
} from "../../scripts/generate-codevalanche-desktop-tauri-nsis-template.mjs"
import { CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP } from "../../scripts/codevalanche-desktop-tauri-payload.mjs"

const repoRoot = process.cwd()
const srcTauri = path.join(repoRoot, "desktop", "src-tauri")
const read = (file: string) => readFileSync(path.join(repoRoot, file), "utf8").replace(/\r\n/gu, "\n")
const committedTemplate = read("desktop/src-tauri/installer-template.nsi")
const forward = read("desktop/src-tauri/installer-rollback.nsh")
const restore = read("desktop/src-tauri/installer-rollback-restore.nsh")

function templates(): Array<[string, string]> {
  const pristine = extractPristineTauriNsisTemplate().text
  const ui = readInstallerUiSource()
  return [
    ["committed", committedTemplate],
    ["production", buildCodevalancheDesktopTauriNsisTemplate(pristine, CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY, ui).text],
    ["rehearsal", buildCodevalancheDesktopTauriNsisTemplate(pristine, CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY, ui).text],
  ]
}

function functionBody(source: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
  const matches = [...source.matchAll(new RegExp(`^\\s*Function ${escaped}\\n([\\s\\S]*?)^\\s*FunctionEnd`, "gmu"))]
  assert.equal(matches.length, 1, `function ${name} must be defined exactly once`)
  return matches[0][1]
}

/** Code lines only: no comments, no blank lines, trimmed. */
function code(source: string): string[] {
  return source.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !/^[;#]/u.test(line))
}

const SKIP_GUARD = [
  "!ifmacrodef CODEVALANCHE_DESKTOP_ROLLBACK_FUNCTIONS",
  "${If} $WixMode <> 1",
]

test("phase 2: an existing install skips the reinstall page, so nothing offers to uninstall it first", () => {
  for (const [name, template] of templates()) {
    const page = functionBody(template, "PageReinstall")
    const marker = page.indexOf("; --- Codevalanche P22")
    assert.ok(marker > 0, `${name}: P22 is missing from PageReinstall`)
    // Before both the passive shortcut (which calls the leave function) and the
    // dialog: neither the GUI nor /P ever reaches the uninstall-first radio.
    assert.ok(marker > page.indexOf("nsis_tauri_utils::SemverCompare"), `${name}: P22 must run after the version compare`)
    assert.ok(marker < page.indexOf("${If} $PassiveMode = 1"), `${name}: P22 must run before the passive branch`)
    assert.ok(marker < page.indexOf("nsDialogs::Create"), `${name}: P22 must run before the page is drawn`)
    const block = code(page.slice(marker, page.indexOf("${If} $PassiveMode = 1")))
    assert.deepEqual(block.slice(0, 2), SKIP_GUARD, `${name}: P22 is guarded by the rollback and leaves WiX migration upstream`)
    assert.deepEqual(block.slice(-3), ["Abort", "${EndIf}", "!endif"], `${name}: every non-WiX install leaves the page with Abort`)
    // The one other exit: a downgrade (allowDowngrades is off) is refused with
    // nothing changed, rather than offered an uninstall.
    const downgrade = block.join("\n")
    assert.match(downgrade, /!if "\$\{ALLOWDOWNGRADES\}" == "false"\n\$\{If\} \$R0 = -1\n[\s\S]*?MessageBox [^\n]*\$\(CV_MSG_DOWNGRADE\)[^\n]*\n[\s\S]*?Quit\n\$\{EndIf\}\n!endif/u)
    assert.deepEqual(block.filter((line) => /^(?:Abort|Quit)\b/u.test(line)), ["Quit", "Abort"], `${name}: P22 exits only by the refusal or the skip`)
    assert.doesNotMatch(downgrade, /ExecWait|UninstallString|uninstallBeforeInstalling/u)
  }
})

test("phase 2: the leave function cannot run the old uninstaller for a non-WiX install", () => {
  for (const [name, template] of templates()) {
    const leave = functionBody(template, "PageLeaveReinstall")
    const label = leave.indexOf("reinst_uninstall:")
    assert.ok(label > 0, `${name}: reinst_uninstall is missing`)
    const after = code(leave.slice(label))
    assert.deepEqual(
      after.slice(0, 7),
      ["reinst_uninstall:", ...SKIP_GUARD, "Goto reinst_done", "${EndIf}", "!endif", "HideWindow"],
      `${name}: the uninstall label is guarded before anything runs`,
    )
    const guard = leave.indexOf("Goto reinst_done", label)
    for (const match of leave.matchAll(/ExecWait/gu)) {
      assert.ok((match.index ?? 0) > guard, `${name}: an ExecWait runs before the P22 guard`)
    }
  }
})

test("phase 2: silent installs are untouched - P22 lives only in the reinstall page's callbacks", () => {
  for (const [name, template] of templates()) {
    const blocks = [...template.matchAll(/; --- Codevalanche P22[\s\S]*?\n\s*; -{20,}/gu)]
    assert.equal(blocks.length, 2, `${name}: P22 is exactly two blocks`)
    const page = template.indexOf("\nFunction PageReinstall\n")
    const leaveEnd = template.indexOf("FunctionEnd", template.indexOf("\nFunction PageLeaveReinstall\n"))
    for (const block of blocks) {
      assert.ok((block.index ?? 0) > page && (block.index ?? 0) < leaveEnd, `${name}: a P22 block escaped the page callbacks`)
      assert.doesNotMatch(block[0], /\$\{Silent\}|SetSilent|\/SD /u, `${name}: P22 must not branch on silent mode`)
    }
  }
})

const sentinelDefine = /^!define CODEVALANCHE_DESKTOP_UPDATE_NOTICE_SENTINEL "([^"]+)"$/mu.exec(forward)?.[1] ?? ""

test("phase 2: new builds ship the rollback-notice sentinel at the path the installer checks", () => {
  assert.equal(sentinelDefine, String.raw`resources\build-info\capabilities\update-rollback-notice`)
  const target = sentinelDefine.replaceAll("\\", "/")
  const entries = Object.entries(CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP).filter(([, mapped]) => mapped === target)
  assert.equal(entries.length, 1, "the payload map must stage exactly one source at the sentinel path")
  const [source] = entries[0]
  assert.doesNotMatch(source, /[*?]/u, "the sentinel is one file, never a glob")
  assert.doesNotMatch(source, /^build-info\//u, "build-info/ is written per build and ignored; the sentinel is a committed capability")
  assert.doesNotMatch(source, /^capabilities\//u, "desktop/src-tauri/capabilities is Tauri's ACL directory")
  const file = path.join(srcTauri, ...source.split("/"))
  assert.ok(readFileSync(file, "utf8").trim().length > 0, `${source} must exist with content`)
  const ignored = spawnSync("git", ["check-ignore", "-q", path.relative(repoRoot, file)], { cwd: repoRoot })
  assert.equal(ignored.status, 1, `${source} must not be ignored by git`)
})

test("phase 2: the restore MessageBox shows only for a restored build without the sentinel, and never with /SD", () => {
  const finish = functionBody(restore, "CodevalancheDesktopRollbackFinish")
  const lines = finish.split("\n").map((line) => line.trim())
  const relaunch = lines.findIndex((line) => line.startsWith("nsis_tauri_utils::RunAsUser"))
  const guard = lines.indexOf("${AndIfNot} ${FileExists} \"$INSTDIR\\${CODEVALANCHE_DESKTOP_UPDATE_NOTICE_SENTINEL}\"")
  assert.ok(relaunch > 0 && guard > relaunch, "the sentinel is checked after the relaunch of the restored payload")
  assert.equal(lines[guard - 1], "${If} $CvUpdFrom != \"\"")
  // The guard's ${If} closes at the matching ${EndIf}; LogicLib nesting is counted.
  let depth = 0
  let end = -1
  for (let index = guard - 1; index < lines.length; index += 1) {
    if (/^\$\{If(?:Not)?\}/u.test(lines[index])) depth += 1
    if (lines[index] === "${EndIf}") depth -= 1
    if (depth === 0) { end = index; break }
  }
  assert.ok(end > guard, "the sentinel guard is not closed")
  const restoredBoxes = lines
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => line.startsWith("MessageBox") && /\$\(CV_MSG_EXTRA_14\)/u.test(line))
  // No packaged runtime is re-authorized after a rollback, so the Node-era
  // "restored, but its runtime could not be re-authorized" notice is gone.
  assert.equal(restoredBoxes.length, 1, "one notice for a whole restore")
  assert.doesNotMatch(finish, /CV_MSG_EXTRA_15/u)
  for (const { line, index } of restoredBoxes) {
    assert.ok(index > guard && index < end, `outside the sentinel guard: ${line}`)
    assert.doesNotMatch(line, /\/SD\b/u, "the notice must show under /S too")
  }
  for (const line of lines.filter((candidate) => candidate.startsWith("MessageBox"))) {
    assert.doesNotMatch(line, /\/SD\b/u, `a restore notice with /SD is invisible to a silent update: ${line}`)
  }
  // Nowhere else in the installer says it.
  const elsewhere = [committedTemplate, forward, restore.replace(finish, ""), read("desktop/src-tauri/installer-hooks.nsh")]
  for (const source of elsewhere) assert.doesNotMatch(source, /MessageBox[^\n]*CV_MSG_EXTRA_(?:14|15)/u)
  // ...and the file it looks for is one the new build really ships.
  assert.ok(Object.values(CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP).includes(sentinelDefine.replaceAll("\\", "/")))
})

type InstallerSource = { path: string; sha256: string; sizeBytes: number }

/** The include graph walked here independently of the module under test. */
function includeClosure(start: string[]): Set<string> {
  const seen = new Set<string>()
  const queue = [...start]
  while (queue.length > 0) {
    const file = queue.shift() as string
    if (seen.has(file)) continue
    seen.add(file)
    for (const match of readFileSync(file, "utf8").matchAll(/^\s*!include\s+(?:\/\S+\s+)*"?([^"\r\n]+?)"?\s*$/gmu)) {
      const target = match[1]
      let resolved = ""
      if (target.startsWith("${__FILEDIR__}\\")) resolved = path.join(path.dirname(file), ...target.slice(15).split("\\"))
      else if (target.startsWith("${CODEVALANCHE_DESKTOP_TAURI_DIR}\\")) resolved = path.join(srcTauri, ...target.slice(34).split("\\"))
      else if (target === "{{installer_hooks}}") resolved = path.join(srcTauri, "installer-hooks.nsh")
      if (resolved && existsSync(resolved)) queue.push(resolved)
    }
  }
  return seen
}

test("phase 2: the build receipt hashes the template, the hooks and every .nsh they include", async () => {
  const module = await import("../../scripts/codevalanche-desktop-nsis-installer-sources.mjs") as {
    collectCodevalancheDesktopNsisInstallerSources: (input: { repoRoot: string; templatePath: string; hooksPath: string }) => InstallerSource[]
  }
  const templatePath = path.join(srcTauri, "installer-template.nsi")
  const hooksPath = path.join(srcTauri, "installer-hooks.nsh")
  const collected = module.collectCodevalancheDesktopNsisInstallerSources({ repoRoot, templatePath, hooksPath })
  const expected = includeClosure([templatePath, hooksPath])
  expected.add(path.join(srcTauri, "installer-ui.nsh")) // P6 inlines it into the template
  for (const file of expected) {
    const relative = path.relative(repoRoot, file).split(path.sep).join("/")
    const entry = collected.find((candidate) => candidate.path === relative)
    assert.ok(entry, `${relative} is compiled into the installer but not hashed`)
    const bytes = readFileSync(file)
    assert.equal(entry.sha256, createHash("sha256").update(bytes).digest("hex"), `${relative} digest`)
    assert.equal(entry.sizeBytes, bytes.length, `${relative} size`)
  }
  // The walk really went through the include graph, past the hooks.
  for (const nested of ["installer-process-authority.nsh", "installer-rollback.nsh", "installer-rollback-restore.nsh", "payload-path-budget.generated.nsh"]) {
    assert.ok(collected.some((entry) => entry.path === `desktop/src-tauri/${nested}`), `${nested} is not hashed`)
  }
  const paths = collected.map((entry) => entry.path)
  assert.deepEqual(paths, [...new Set(paths)].sort(), "sorted, one entry per file")
  for (const entry of collected) assert.match(entry.path, /^desktop\/src-tauri\/[^\\]+\.(?:nsh|nsi)$/u)

  // An include the walker cannot resolve fails the build instead of going unhashed.
  const fixture = mkdtempSync(path.join(tmpdir(), "cv-nsis-sources-"))
  try {
    mkdirSync(path.join(fixture, "desktop", "src-tauri"), { recursive: true })
    const fixtureHooks = path.join(fixture, "desktop", "src-tauri", "installer-hooks.nsh")
    const fixtureTemplate = path.join(fixture, "desktop", "src-tauri", "installer-template.nsi")
    writeFileSync(fixtureTemplate, '!include "{{installer_hooks}}"\n')
    writeFileSync(fixtureHooks, '!include "${SOMEWHERE_ELSE}\\elsewhere.nsh"\n')
    assert.throws(
      () => module.collectCodevalancheDesktopNsisInstallerSources({ repoRoot: fixture, templatePath: fixtureTemplate, hooksPath: fixtureHooks }),
      /installer_include_unresolved/u,
    )
    writeFileSync(fixtureHooks, '!include "${__FILEDIR__}\\missing.nsh"\n')
    assert.throws(
      () => module.collectCodevalancheDesktopNsisInstallerSources({ repoRoot: fixture, templatePath: fixtureTemplate, hooksPath: fixtureHooks }),
      /installer_include_missing/u,
    )
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})

test("phase 2: the build writes the hashes, refuses sources that changed under the bundler, and the evidence binds them", () => {
  const build = read("scripts/build-codevalanche-desktop-tauri-windows.mjs")
  // b414ebf65 wraps the bundle step in a build observation (measureAsync("build:nsis", ...)).
  const bundle = build.indexOf('measureAsync("build:nsis", () => runTauri(["bundle"')
  const before = build.lastIndexOf("collectCodevalancheDesktopNsisInstallerSources(", bundle)
  const after = build.indexOf("collectCodevalancheDesktopNsisInstallerSources(", bundle)
  assert.ok(before > 0 && after > bundle, "the sources are hashed right before the NSIS bundle and again right after it")
  assert.match(build.slice(after, after + 600), /installer_sources_changed_during_bundle/u)
  assert.match(build, /\n {2}installerSources,\n/u, "the receipt carries the hashes")
  const acceptance = read("scripts/release/user-browser-installed-acceptance-evidence.mjs")
  assert.match(acceptance, /"installerHooks", "installerSources", "nsisExtraction"/u, "the acceptance gate knows the receipt's new key")
  const evidence = read("scripts/codevalanche-desktop-supply-chain-evidence.mjs")
  assert.match(evidence, /normalizeInstallerSources\(receipt\.installerSources/u, "the release evidence binds the hashes into the receipt identity")
})
