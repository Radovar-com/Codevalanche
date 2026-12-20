// WP-INSTALL / M-GH::GR-25: the install and data identity of the shipped
// Windows product is a contract with every existing installation, independent
// of the repository's name. An update must land over the existing install
// (same uninstall GUID, same install registry key, same bundle identifier and
// single-instance identity, same profile root and credential namespace), so a
// repository rename or transfer can never mint a second install or an empty
// profile. A real identity change needs its own mandate and data migration;
// this test is the tripwire that makes such a change explicit.
//
// Static source evidence only: it does not run an installer, read the
// Registry or open a profile.
import assert from "node:assert/strict"
import fs from "node:fs"
import { test } from "node:test"
import { PRODUCTION_UNINSTALL_GUID } from "../../scripts/codevalanche-desktop-install-identity.mjs"
import {
  buildCodevalancheDesktopTauriNsisTemplate,
  CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY,
  CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY,
  extractPristineTauriNsisTemplate,
} from "../../scripts/generate-codevalanche-desktop-tauri-nsis-template.mjs"

const read = (file: string) => fs.readFileSync(new URL(`../../${file}`, import.meta.url), "utf8").replace(/\r\n/gu, "\n")
const tauri = JSON.parse(read("desktop/src-tauri/tauri.conf.json"))
const template = read("desktop/src-tauri/installer-template.nsi")
const hooks = read("desktop/src-tauri/installer-hooks.nsh")
const sidecar = read("desktop/src-tauri/src/sidecar.rs")
const recovery = read("desktop/src-tauri/src/commands/authorities/install_rollback_recovery.rs")
// L9: the product's names, and a rehearsal build's separate ones, live in one module.
const installIdentity = read("desktop/src-tauri/src/install_identity.rs")
const productionValue = (name: string) =>
  installIdentity.match(new RegExp(`pub const ${name}: &str =\\s*if REHEARSAL \\{ "[^"]+" \\} else \\{ "([^"]+)" \\};`, "u"))?.[1]
const credentialAuthority = read("desktop/native/rust/codevalanche-account-credential-authority/src/lib.rs")

// The measured identity of installations already in the field.
const CANONICAL = Object.freeze({
  bundleIdentifier: "com.codevalanche.desktop.shell",
  productName: "Codevalanche",
  mainBinaryName: "Codevalanche",
  uninstallGuid: "ea2317f8-f722-5812-9850-4dffeedd924d",
  userDataDirName: "creator-desktop",
})

// Names a repository (old or new) can have. None of them may be part of the
// install/data identity.
const REPOSITORY_NAMES = ["codevalanche-desktop-releases", "creator-desktop-releases", "example-dev", "Radovar", "Creator/Creator"]

test("GR-25: bundle identifier, product name and main binary stay the canonical install identity", () => {
  assert.equal(tauri.identifier, CANONICAL.bundleIdentifier)
  assert.equal(tauri.productName, CANONICAL.productName)
  assert.equal(tauri.mainBinaryName, CANONICAL.mainBinaryName)
  assert.equal(CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY.productName, CANONICAL.productName)
  // An update must install over the existing per-user install, never beside it.
  assert.equal(tauri.bundle.windows.nsis.installMode, "currentUser")
  assert.equal(tauri.bundle.windows.allowDowngrades, false)
})

test("GR-25: the single-instance identity is the bundle identifier, so an update does not run beside the old app", () => {
  assert.match(recovery, /const SINGLE_INSTANCE_IDENTIFIER: &str = crate::install_identity::TAURI_IDENTIFIER;/u)
  assert.equal(productionValue("TAURI_IDENTIFIER"), CANONICAL.bundleIdentifier)
})

test("GR-25: every copy of the uninstall GUID and install registry key names the same production GUID", () => {
  assert.equal(PRODUCTION_UNINSTALL_GUID, CANONICAL.uninstallGuid)
  assert.equal(CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY.uninstallKeyGuid, CANONICAL.uninstallGuid)
  assert.match(template, new RegExp(`^!define CODEVALANCHE_DESKTOP_APP_GUID "${CANONICAL.uninstallGuid}"$`, "mu"))
  assert.match(template, new RegExp(`^!define CODEVALANCHE_DESKTOP_INSTALL_REGISTRY_KEY "Software\\\\${CANONICAL.uninstallGuid}"$`, "mu"))
  assert.match(template, new RegExp(`^!define UNINSTKEY "Software\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\Uninstall\\\\${CANONICAL.uninstallGuid}"$`, "mu"))
  // No second, different GUID-shaped uninstall/app key may appear in the shipped template.
  const defined = [...template.matchAll(/^!define (?:CODEVALANCHE_DESKTOP_APP_GUID|CODEVALANCHE_DESKTOP_INSTALL_REGISTRY_KEY|UNINSTKEY) "([^"]+)"$/gmu)].map(match => match[1])
  assert.equal(defined.length, 3)
  for (const value of defined) assert.ok(value.endsWith(CANONICAL.uninstallGuid), value)
})

test("GR-25: the profile root and credential namespace stay creator-desktop and uninstall keeps user data", () => {
  assert.match(sidecar, /pub const CODEVALANCHE_USER_DATA_DIR_NAME: &str = crate::install_identity::USER_DATA_DIR_NAME;/u)
  assert.equal(productionValue("USER_DATA_DIR_NAME"), CANONICAL.userDataDirName)
  assert.match(credentialAuthority, new RegExp(`safe_storage_password_with_keychain\\("${CANONICAL.userDataDirName}"`, "u"))
  const postUninstall = hooks.split("!macro NSIS_HOOK_POSTUNINSTALL")[1]?.split("!macroend")[0] ?? ""
  assert.ok(postUninstall.length > 0, "NSIS_HOOK_POSTUNINSTALL is present")
  assert.doesNotMatch(postUninstall.split("\n").filter(line => !line.trim().startsWith(";")).join("\n"), /RMDir|APPDATA|LOCALAPPDATA/u)
})

test("GR-25: no install/data identity value is derived from a repository name", () => {
  const identityValues = [
    tauri.identifier, tauri.productName, tauri.mainBinaryName, PRODUCTION_UNINSTALL_GUID,
    ...Object.values(CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY).map(String),
    CANONICAL.userDataDirName,
  ]
  for (const value of identityValues) {
    for (const repository of REPOSITORY_NAMES) assert.ok(!value.toLowerCase().includes(repository.toLowerCase()), `${value} must not contain ${repository}`)
  }
})

test("L9: a rehearsal build keeps its own data, identifier, links, shortcuts and no update feed", () => {
  const rehearsalValue = (name: string) =>
    installIdentity.match(new RegExp(`pub const ${name}: &str =\\s*if REHEARSAL \\{ "([^"]+)" \\}`, "u"))?.[1]
  assert.equal(rehearsalValue("USER_DATA_DIR_NAME"), "creator-desktop-rehearsal")
  assert.equal(rehearsalValue("TAURI_IDENTIFIER"), "com.codevalanche.desktop.shell.rehearsal")
  assert.equal(rehearsalValue("LINK_SCHEME"), "codevalanche-rehearsal")
  const build = read("scripts/build-codevalanche-desktop-tauri-windows.mjs")
  assert.match(build, /overlay\.identifier = "com\.codevalanche\.desktop\.shell\.rehearsal"/u)
  assert.match(build, /baseBuildEnv\.CODEVALANCHE_DESKTOP_INSTALL_IDENTITY = installIdentity/u)
  assert.match(sidecar, /if crate::install_identity::REHEARSAL \{\s*\/\/ A rehearsal build never updates/u)
  const pristine = extractPristineTauriNsisTemplate()
  const rehearsal = buildCodevalancheDesktopTauriNsisTemplate(pristine.text, CODEVALANCHE_DESKTOP_WINDOWS_REHEARSAL_IDENTITY, "")
  assert.match(rehearsal.text, /^!define PRODUCTNAME "Codevalanche Rehearsal"$/mu)
  const production = buildCodevalancheDesktopTauriNsisTemplate(pristine.text, CODEVALANCHE_DESKTOP_WINDOWS_INSTALL_IDENTITY, "")
  assert.match(production.text, /^!define PRODUCTNAME "\{\{product_name\}\}"$/mu)
})
