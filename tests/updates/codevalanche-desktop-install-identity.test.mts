import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { verifyInstalledIdentity } from "../../scripts/codevalanche-desktop-install-identity.mjs"

const guid = "ea2317f8-f722-5812-9850-4dffeedd924d"
const root = String.raw`C:\Users\fixture\AppData\Local\Programs\Creator Desktop\Codevalanche`
const expected = { guid, installDir: root, version: "0.2.7605" }
const entry = {
  hive: "HKCU", view: "Registry64", key: guid,
  displayName: "Codevalanche", displayVersion: expected.version,
  installLocation: `"${root}"`, uninstallString: `"${root}\\uninstall.exe"`,
  executable: { path: `${root}\\Codevalanche.exe`, fileVersion: expected.version, productVersion: expected.version },
}

test("canonical key wins over a same-name preview regardless of enumeration order", () => {
  const preview = { ...entry, key: "c0de0000-0000-4000-8000-rehearsal0c0", displayVersion: "0.2.0", installLocation: String.raw`C:\Temp\cv-v5` }
  for (const entries of [[preview, entry], [entry, preview]]) {
    assert.equal(verifyInstalledIdentity(entries, expected).ok, true)
  }
  assert.equal(verifyInstalledIdentity([preview], expected).ok, false)
})

test("stale canonical version cannot be masked by a matching preview or executable", () => {
  const result = verifyInstalledIdentity([{ ...entry, displayVersion: "0.2.0" }], expected)
  assert.equal(result.ok, false)
  assert.ok(result.errors.includes("registry_version_mismatch"))
})

test("identity verification rejects wrong path, hive, view, duplicate keys and executable metadata", () => {
  for (const mutation of [
    { installLocation: String.raw`C:\Temp\cv-v5` }, { hive: "HKLM" }, { view: "Registry32" },
    { uninstallString: String.raw`"C:\Other\uninstall.exe"` },
    { executable: { ...entry.executable, productVersion: "0.2.0" } },
    { executable: { ...entry.executable, path: String.raw`C:\Other\Codevalanche.exe` } },
  ]) assert.equal(verifyInstalledIdentity([{ ...entry, ...mutation }], expected).ok, false, JSON.stringify(mutation))
  assert.equal(verifyInstalledIdentity([entry, entry], expected).ok, false)
  assert.equal(verifyInstalledIdentity([entry], { ...expected, version: "" }).ok, false)
})

test("registry writer checks errors and reads back version and location before postinstall success", () => {
  const source = readFileSync(new URL("../../desktop/src-tauri/installer-template.nsi", import.meta.url), "utf8")
  const section = source.split("Section Install\n")[1]?.split("SectionEnd")[0]
    ?? source.replace(/\r\n/g, "\n").split("Section Install\n")[1]?.split("SectionEnd")[0]
  assert.ok(section)
  assert.match(section, /ClearErrors\s+WriteRegStr SHCTX "\$\{UNINSTKEY\}" "DisplayVersion"/u)
  assert.match(section, /ReadRegStr \$R8 SHCTX "\$\{UNINSTKEY\}" "DisplayVersion"/u)
  assert.match(section, /ReadRegStr \$R9 SHCTX "\$\{UNINSTKEY\}" "InstallLocation"/u)
  assert.ok(section.indexOf('"registry:verified"') < section.indexOf("!insertmacro NSIS_HOOK_POSTINSTALL"))
  assert.match(section, /registry:failed[\s\S]*?SetErrorLevel 2\s+Abort/u)
})

// Execute the generated P17 instruction plan against an in-memory registry.
// This covers the exact jumps/error edges; the separate compile-only fixture
// checks NSIS syntax. It deliberately makes no claim about Windows ACL behavior.
function runRegistryPlan(failure?: { write?: string; read?: string; corrupt?: string }) {
  const source = readFileSync(new URL("../../desktop/src-tauri/installer-template.nsi", import.meta.url), "utf8")
  const block = source.split("; --- Codevalanche P17 ")[1].split("; -------------------------------------------------------------------------")[0]
  const lines = block.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean).slice(1)
  const labels = new Map(lines.flatMap((line, index) => line.endsWith(":") ? [[line.slice(0, -1), index]] : []))
  const registry = new Map<string, string>([["DisplayVersion", "stale"]])
  const registers = new Map<string, string>()
  let errors = false
  let verified = false
  for (let pc = 0; pc < lines.length; pc++) {
    const line = lines[pc]
    if (line === "ClearErrors") { errors = false; continue }
    const write = /^WriteRegStr SHCTX "\$\{UNINSTKEY\}" "([^"]+)" "(.*)"$/u.exec(line)
    if (write) {
      if (write[1] === failure?.write) errors = true
      else registry.set(write[1], write[2])
      continue
    }
    const read = /^ReadRegStr \$(R[789]) SHCTX "\$\{UNINSTKEY\}" "([^"]+)"$/u.exec(line)
    if (read) {
      if (read[2] === failure?.read) errors = true
      registers.set(read[1], read[2] === failure?.corrupt ? "unexpected" : registry.get(read[2]) || "")
      continue
    }
    const compare = /^StrCmp \$(R[789]) "(.*)" 0 (\w+)$/u.exec(line)
    const jump = line.startsWith("Goto ") ? line.slice(5)
      : line.startsWith("IfErrors ") && errors ? line.slice(9)
      : compare && registers.get(compare[1]) !== compare[2] ? compare[3] : null
    if (jump) { assert.ok(labels.has(jump)); pc = labels.get(jump)!; continue }
    if (line === "Abort") return { ok: false, verified }
    if (line.includes('codevalancheDesktopTrace "registry:verified"')) verified = true
  }
  return { ok: true, verified }
}

test("generated writer plan refuses every failed write, failed read and read-back mismatch", () => {
  assert.deepEqual(runRegistryPlan(), { ok: true, verified: true })
  for (const name of ["DisplayVersion", "InstallLocation", "UninstallString"]) {
    for (const operation of ["write", "read", "corrupt"]) {
      assert.deepEqual(runRegistryPlan({ [operation]: name }), { ok: false, verified: false }, `${operation}:${name}`)
    }
  }
})
