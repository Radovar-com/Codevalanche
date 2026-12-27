import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { readDetectedShells } from "../../lib/desktop/readDetectedShells.ts"
import { resolveCodevalancheDesktopIntegratedShell } from "../../lib/desktop/codevalancheDesktopTerminalShellCatalog.ts"
import { CODEVALANCHE_DESKTOP_SHELL_LABELS, codevalancheDesktopTerminalPlatform } from "../../lib/desktop/platform/terminal.ts"

const cmd = { shell: "cmd", label: "Command Prompt", executablePath: " /shell/cmd " }
const bash = { shell: "bash", label: "Bash", executablePath: "/shell/bash" }
const zsh = { shell: "zsh", label: "Zsh", executablePath: "/shell/zsh" }
const payload = (platform: string, shells: unknown[]) => ({ ok: true, platform, shells })

test("detector order and labels agree with the shell vocabulary already used by the terminal", () => {
  const root = new URL("../../desktop/native/rust/codevalanche-native-host/src/", import.meta.url)
  const native = readFileSync(new URL("terminal_shells.rs", root), "utf8")
  assert.ok(native.includes("for &shell in shell_order(platform, environment)"))
  for (const [platform, name] of [["win32", "WINDOWS_SHELLS"], ["darwin", "MACOS_SHELLS"], ["linux", "LINUX_SHELLS"]] as const) {
    const { shellOrder } = codevalancheDesktopTerminalPlatform(platform)
    assert.ok(native.includes(`"${platform}" => ${name},`))
    const order = shellOrder.map(shell => JSON.stringify(shell)).join(", ")
    assert.ok(native.includes(`const ${name}: &[&str] = &[${order}];`))
    for (const shell of shellOrder) assert.ok(native.includes(`"${shell}" => "${CODEVALANCHE_DESKTOP_SHELL_LABELS[shell]}",`))
  }
})

test("legacy replies keep their paths and diagnostics, labels come from the trusted list", () => {
  const row = { ...cmd, label: "older display", future: "retained" }
  assert.deepEqual(readDetectedShells({ ok: true, shells: [row] }), [{ ...cmd, future: row.future }])
  assert.deepEqual(readDetectedShells(payload("unsupported", [])), [])
})

test("both login orders remain authoritative for automatic selection", () => {
  for (const order of [[zsh, bash], [bash, zsh]]) {
    const detected = readDetectedShells(payload("linux", order))
    assert.ok(detected)
    assert.deepEqual(detected, order)
    assert.equal(resolveCodevalancheDesktopIntegratedShell({ preference: "auto", detected }).shell, order[0].shell)
  }
})

test("a contradictory or incomplete inventory never silently changes the automatic shell", () => {
  for (const value of [
    null, { ok: false, shells: [cmd] }, { ok: true, shells: null }, { ok: true, shells: [cmd], error: "failed" },
    { ok: true, platform: 1, shells: [cmd] }, payload("win32", [bash]), payload("darwin", [cmd]),
    payload("linux", [null, bash]), payload("linux", [{ ...bash, shell: "unrecognized" }]),
    payload("linux", [{ ...bash, executablePath: " " }]), payload("win32", [cmd, { ...cmd, executablePath: "other" }]),
  ]) assert.equal(readDetectedShells(value), null)
})
