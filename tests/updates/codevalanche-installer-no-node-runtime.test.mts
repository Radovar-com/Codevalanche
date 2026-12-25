// The application ships no Node: no node.exe in any payload profile, no Node
// step, string or entitlement in the installer. The ONE allowed mention is the
// legacy stop target in installer-process-authority.ps1, which closes the
// node.exe an OLDER installed build may still run before its files are replaced.
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import {
  CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PROFILES,
  CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP,
  planCodevalancheDesktopTauriPayload,
} from "../../scripts/codevalanche-desktop-tauri-payload.mjs"
import { collectCodevalancheDesktopNsisInstallerSources } from "../../scripts/codevalanche-desktop-nsis-installer-sources.mjs"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const srcTauri = "desktop/src-tauri"
const read = (relative: string) => fs.readFileSync(path.join(repoRoot, relative), "utf8").replace(/\r\n/gu, "\n")
const NODE_EXE = /node\.exe/iu
const NODE_PAYLOAD = /(?:^|[/\\])(?:runtime[/\\]+node(?:[/\\]|$)|node(?:\.exe)?$)/iu
const LEGACY_STOP_LINE = "$nodeTarget = [IO.Path]::GetFullPath([IO.Path]::Combine($installRoot, 'resources\\runtime\\node\\node.exe'))"

function installerFiles(): string[] {
  const nsis = collectCodevalancheDesktopNsisInstallerSources({
    repoRoot,
    templatePath: path.join(repoRoot, srcTauri, "installer-template.nsi"),
    hooksPath: path.join(repoRoot, srcTauri, "installer-hooks.nsh"),
  }).map((entry: { path: string }) => entry.path)
  const siblings = fs.readdirSync(path.join(repoRoot, srcTauri))
    .filter((name) => /\.(?:nsh|nsi|ps1|plist|manifest)$/u.test(name) || /^(?:tauri(?:\.[a-z]+)?\.conf|installer-locales)\.json$/u.test(name))
    .map((name) => `${srcTauri}/${name}`)
  const assets = fs.readdirSync(path.join(repoRoot, srcTauri, "installer-assets"))
    .filter((name) => /\.(?:ps1|nsh)$/u.test(name)).map((name) => `${srcTauri}/installer-assets/${name}`)
  const languages = fs.readdirSync(path.join(repoRoot, srcTauri, "installer-tauri-languages"))
    .map((name) => `${srcTauri}/installer-tauri-languages/${name}`)
  return [...new Set([...nsis, ...siblings, ...assets, ...languages])].sort()
}

test("no payload profile ships node.exe or a Node runtime directory", () => {
  for (const [source, destination] of Object.entries(CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP as Record<string, string>)) {
    assert.doesNotMatch(source, NODE_PAYLOAD, `resource source ${source}`)
    assert.doesNotMatch(destination, NODE_PAYLOAD, `resource destination ${destination}`)
  }
  for (const profile of CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PROFILES as readonly string[]) {
    const { resources } = planCodevalancheDesktopTauriPayload(profile) as { resources: Record<string, string | null> }
    for (const destination of Object.values(resources)) {
      if (destination !== null) assert.doesNotMatch(destination, NODE_PAYLOAD, `${profile} ships ${destination}`)
    }
  }
})

test("node.exe appears in no installer file except the legacy stop target", () => {
  const files = installerFiles()
  assert.ok(files.includes(`${srcTauri}/installer-hooks.nsh`) && files.includes(`${srcTauri}/installer-template.nsi`), "the installer sources were found")
  for (const file of files) {
    const lines = read(file).split("\n")
    const hits = lines.map((line, index) => ({ line: line.trim(), number: index + 1 })).filter(({ line }) => NODE_EXE.test(line))
    if (file === `${srcTauri}/installer-process-authority.ps1`) {
      // Exactly the stop target, and only inside StopSidecar: nothing runs it,
      // copies it, grants it access or writes it.
      assert.deepEqual(hits.map(({ line }) => line), [LEGACY_STOP_LINE], `${file}: ${JSON.stringify(hits)}`)
      const text = lines.join("\n")
      const stop = text.indexOf('"StopSidecar" {')
      const next = text.indexOf('\n  "', stop + 1)
      const at = text.indexOf(LEGACY_STOP_LINE)
      assert.ok(stop >= 0 && at > stop && (next < 0 || at < next), "the node.exe target lives only in StopSidecar")
      assert.doesNotMatch(text, /Start-Process[^\n]*nodeTarget|&\s*\$nodeTarget|icacls|Set-Acl[^\n]*node/iu)
    } else {
      assert.deepEqual(hits, [], `${file} mentions node.exe`)
    }
  }
})

test("the installer carries no Node provider step, message or entitlement", () => {
  const catalog = JSON.parse(read(`${srcTauri}/installer-locales.json`)) as { messages: Record<string, Record<string, string>> }
  for (const [key, translations] of Object.entries(catalog.messages)) {
    assert.doesNotMatch(translations.en ?? "", /\bNode\b/u, `${key} still talks about Node`)
  }
  for (const file of installerFiles().filter((name) => /\.(?:nsh|nsi)$/u.test(name))) {
    const code = read(file).split("\n").filter((line) => !/^\s*;/u.test(line)).join("\n")
    assert.doesNotMatch(code, /ProviderAuthority|appcontainer-provider|runtime\\node\b|NODE_RUNTIME_GENERATED/iu, file)
  }
  assert.equal(fs.existsSync(path.join(repoRoot, srcTauri, "installer-appcontainer-provider-authority.ps1")), false)
  assert.equal(fs.existsSync(path.join(repoRoot, srcTauri, "installer-assets/installer-appcontainer-provider-authority.ps1")), false)
  // V8's JIT was the only reason for these on macOS.
  assert.doesNotMatch(read(`${srcTauri}/entitlements.macos.plist`), /allow-jit|allow-unsigned-executable-memory|disable-executable-page-protection/u)
})

// The phone bridge runs in Rust inside the app (owner, 17 Dec 2026). Its Node
// sources (desktop/bridge/*.mjs) stay in the tree as the specification, but no
// payload, Tauri config or build overlay may carry them again.
const NODE_BRIDGE = /(?:^|[/\\])desktop[/\\]+bridge(?:[/\\]|$)|(?:^|[/\\])bridge[/\\][^/\\]*\.(?:mjs|cjs|js)$|host\.mjs/iu

test("no payload profile ships the Node phone bridge (desktop/bridge)", () => {
  for (const [source, destination] of Object.entries(CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP as Record<string, string>)) {
    assert.doesNotMatch(source, NODE_BRIDGE, `resource source ${source}`)
    assert.doesNotMatch(destination, NODE_BRIDGE, `resource destination ${destination}`)
  }
  for (const profile of CODEVALANCHE_DESKTOP_TAURI_PAYLOAD_PROFILES as readonly string[]) {
    const { resources } = planCodevalancheDesktopTauriPayload(profile) as { resources: Record<string, string | null> }
    for (const [source, destination] of Object.entries(resources)) {
      if (destination === null) continue
      assert.doesNotMatch(source, NODE_BRIDGE, `${profile} ships ${source}`)
      assert.doesNotMatch(destination, NODE_BRIDGE, `${profile} ships ${destination}`)
    }
  }
})

test("the Tauri configs bundle no Node runtime, no Node bridge and no sidecar binaries", () => {
  for (const name of fs.readdirSync(path.join(repoRoot, srcTauri)).filter((file) => /^tauri(?:\.[a-z]+)?\.conf\.json$/u.test(file))) {
    const config = JSON.parse(read(`${srcTauri}/${name}`)) as { bundle?: { resources?: unknown, externalBin?: unknown } }
    const bundle = JSON.stringify({ resources: config.bundle?.resources ?? null, externalBin: config.bundle?.externalBin ?? null })
    assert.doesNotMatch(bundle, NODE_EXE, `${name} bundles node.exe`)
    assert.doesNotMatch(bundle, NODE_BRIDGE, `${name} bundles the Node bridge`)
    assert.equal(config.bundle?.externalBin, undefined, `${name} declares externalBin`)
  }
  const overlay = read("scripts/build-codevalanche-desktop-tauri-windows.mjs").split("\n").filter((line) => !/^\s*\/\//u.test(line)).join("\n")
  assert.doesNotMatch(overlay, /externalBin/u, "the Windows build overlay adds sidecar binaries")
  assert.doesNotMatch(overlay, /["'`][^"'`]*desktop[/\\]+bridge[^"'`]*["'`]/u, "the Windows build overlay names desktop/bridge")
})

// The Node phone bridge host was removed from the tree (owner, 17 Dec 2026: "Da la tot").
// The shell hosts the Rust bridge in process; nothing may bring the Node host back:
// not its sources, not a spawn of `node host.mjs`, not a config field naming a Node runtime.
const RETIRED_NODE_BRIDGE_HOST = ["host.mjs", "start.mjs", "server.mjs", "session.mjs", "companionRelayBinding.mjs", "companionRelayOwner.mjs"]

test("the Node phone bridge host is gone from the tree and the shell cannot spawn it", () => {
  for (const file of RETIRED_NODE_BRIDGE_HOST) {
    assert.equal(fs.existsSync(path.join(repoRoot, "desktop/bridge", file)), false, `desktop/bridge/${file} is back`)
  }
  const mobileBridge = `${srcTauri}/src/commands/authorities/mobile_bridge`
  const shell = [`${mobileBridge}.rs`, ...fs.readdirSync(path.join(repoRoot, mobileBridge))
    .filter((file) => file.endsWith(".rs")).map((file) => `${mobileBridge}/${file}`)]
    .map((file) => [file, read(file).split("\n").filter((line) => !/^\s*\/\//u.test(line)).join("\n")] as const)
  for (const [file, text] of shell) {
    assert.doesNotMatch(text, /"host\.mjs"/u, `${file} names host.mjs outside a comment`)
    assert.doesNotMatch(text, /\bnode_executable\b|\bNodeProcess\b|node_(?:before|after)_spawn_hook/u, `${file} carries the Node bridge plumbing`)
  }
  const bootstrap = read(`${srcTauri}/src/bootstrap.rs`)
  assert.doesNotMatch(bootstrap, /\bfn resolve_node_executable\b/u, "bootstrap resolves a Node again")
  const authorities = read(`${srcTauri}/src/commands/authorities/mod.rs`)
  // The shell builds its bridge config in rust_host::shell_config, which hosts the Rust bridge in process.
  assert.match(authorities, /let bridge_config = mobile_bridge::rust_host::shell_config\(/u, "the shell no longer builds the Rust bridge config")
  const rustHost = read(`${mobileBridge}/rust_host.rs`)
  const shellConfig = rustHost.slice(rustHost.indexOf("pub(crate) fn shell_config("), rustHost.indexOf("pub fn rust_bridge_factory("))
  assert.match(shellConfig, /in_process_host: Some\(rust_bridge_factory\(kinds\)\),/u, "the shell no longer hosts the Rust bridge")
})
