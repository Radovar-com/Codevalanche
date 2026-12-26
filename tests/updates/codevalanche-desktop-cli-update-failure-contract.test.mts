/**
 * The CLI update failure contract: every refusal the update host, the desktop
 * authority and the Settings bridge can produce has a failure class, and the
 * host's refusal envelope may carry a bounded step diagnostic and nothing else.
 *
 * Installed 0.2.7793, 23 Sep 2026: an npm update of Gemini failed with
 * `cli_update_command_failed`, Settings printed that code as the sentence, and
 * nothing about the failure reached main.log. The classification below is what
 * the Settings sentence is chosen from, so a code nobody classified would fall
 * back to the generic sentence silently. These tests read the Rust sources so
 * a new code there fails here instead.
 */

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { codevalancheRustProductionSource, codevalancheRustProductionSources } from "../_helpers/codevalancheRustProductionSources.ts"

import {
  CODEVALANCHE_DESKTOP_CLI_UPDATE_HOST_FAILURE_CLASSES,
  CODEVALANCHE_DESKTOP_CLI_UPDATE_SHELL_FAILURE_CLASSES,
  CODEVALANCHE_DESKTOP_CLI_UPDATE_RUNTIME_PACK_FAILURE_CLASSES,
  classifyCodevalancheDesktopCliUpdateFailure,
  readCodevalancheDesktopCliUpdateHostEnvelope,
} from "../../lib/desktop/codevalancheDesktopCliUpdateContract.ts"

const REPO_ROOT = process.cwd()

/** String-literal codes across the complete declared production module tree. */
function productionCodes(relativePath: string, pattern: RegExp): Set<string> {
  return new Set(codevalancheRustProductionSources(REPO_ROOT, relativePath)
    .flatMap((source) => [...source.matchAll(pattern)].map((match) => match[1]!)))
}

test("production refusal census excludes test items without hiding later production codes", () => {
  const source = String.raw`
    const BEFORE: &str = "cli_update_before";
    #[cfg(test)]
    mod tests { const ONLY_TEST: &str = r###"} cli_update_test {"###; /* } */ }
    const AFTER: &str = "cli_update_after";
    #[cfg(test)]
    fn fixture() { let brace = '}'; let nested = { "cli_update_fixture" }; }
    const END: &str = "cli_update_end";
  `
  const codes = [...codevalancheRustProductionSource(source).matchAll(/"(cli_update_[a-z_]+)"/gu)].map((match) => match[1])
  assert.deepEqual(codes, ["cli_update_before", "cli_update_after", "cli_update_end"])
})

test("every refusal the update host can print is classified, and no classified host code is stale", () => {
  const hostCodes = productionCodes(
    "desktop/native/rust/codevalanche-cli-update/src/main.rs",
    /"((?:cli_update|harness_manifest)_[a-z0-9_]+)/gu,
  )
  assert.ok(hostCodes.size > 30, `the host source scan found only ${hostCodes.size} codes; it proves nothing`)
  const classified = new Set(Object.keys(CODEVALANCHE_DESKTOP_CLI_UPDATE_HOST_FAILURE_CLASSES))
  assert.deepEqual([...hostCodes].filter((code) => !classified.has(code)).sort(), [], "host codes with no failure class")
  assert.deepEqual([...classified].filter((code) => !hostCodes.has(code)).sort(), [], "classified host codes the host no longer emits")
})

test("every refusal the desktop authority and its adapter add is classified", () => {
  const shellCodes = new Set([
    ...productionCodes("desktop/src-tauri/src/commands/authorities/cli_update.rs", /"((?:cli_update|codevalanche_update)_[a-z0-9_]+)"/gu),
    ...productionCodes("desktop/src-tauri/src/commands/cli_update.rs", /"(cli_update_[a-z0-9_]+)"/gu),
  ])
  assert.ok(shellCodes.size > 8, `the shell source scan found only ${shellCodes.size} codes; it proves nothing`)
  const classified = new Set([
    ...Object.keys(CODEVALANCHE_DESKTOP_CLI_UPDATE_HOST_FAILURE_CLASSES),
    ...Object.keys(CODEVALANCHE_DESKTOP_CLI_UPDATE_SHELL_FAILURE_CLASSES),
  ])
  assert.deepEqual([...shellCodes].filter((code) => !classified.has(code)).sort(), [])
})

test("every refusal the Settings bridge client invents is classified", () => {
  // The bridge client is the panel plus its maintenance actions, where the
  // update call moved so automatic CLI updates use the same door (10 Oct 2026).
  const panel = [
    "app/studio/settings/_components/CodevalancheDesktopCliQualificationPanel.tsx",
    "app/studio/settings/_components/codevalancheDesktopCliMaintenanceActions.ts",
  ].map((file) => readFileSync(path.join(REPO_ROOT, file), "utf8")).join("\n")
  const panelCodes = new Set([...panel.matchAll(/error: "((?:cli_update|cli_install)_[a-z0-9_]+)"/gu)].map((match) => match[1]!))
  assert.ok(panelCodes.size >= 4, `found only ${panelCodes.size} panel codes`)
  const classified = new Set([
    ...Object.keys(CODEVALANCHE_DESKTOP_CLI_UPDATE_HOST_FAILURE_CLASSES),
    ...Object.keys(CODEVALANCHE_DESKTOP_CLI_UPDATE_SHELL_FAILURE_CLASSES),
  ])
  assert.deepEqual([...panelCodes].filter((code) => !classified.has(code)).sort(), [])
})

// 12 Oct 2026: Codex updates install a runtime pack, so a refused download came
// back as `download_failed`, fell through to try_again and told the owner to
// close his terminals. Every runtime-pack refusal the activation can return is classified.
test("every refusal the Codex runtime-pack install can return is classified", () => {
  const source = readFileSync(path.join(REPO_ROOT, "lib/ai/runtimePackActivation.ts"), "utf8")
  const union = /export type CodevalancheRuntimePackActivationRefusal =([^]*?)\n\n/u.exec(source.replace(/\r\n/gu, "\n"))?.[1] ?? ""
  const codes = [...union.matchAll(/"([a-z_]+)"/gu)].map((match) => match[1]!).sort()
  assert.ok(codes.length >= 10, `found only ${codes.length} runtime-pack refusals`)
  assert.deepEqual(Object.keys(CODEVALANCHE_DESKTOP_CLI_UPDATE_RUNTIME_PACK_FAILURE_CLASSES).sort(), codes)
  assert.equal(classifyCodevalancheDesktopCliUpdateFailure("download_failed"), "nothing_changed")
  // A Codex run started while the pack downloaded: a running copy is the known cause.
  assert.equal(classifyCodevalancheDesktopCliUpdateFailure("runtime_pack_busy"), "in_use")
})

test("the classes say what state the CLI is in", () => {
  const expectations = [
    // The measured production failure: the install step failed, npm and the
    // host put the previous version back.
    ["cli_update_command_failed", "rolled_back"],
    // A fetch never touches the prefix.
    ["cli_update_download_failed", "nothing_changed"],
    ["cli_update_command_timeout", "nothing_changed"],
    // A new Codex that was only slow did not fail its check; any other failed trial did.
    ["canary_timed_out", "check_timed_out"],
    ["canary_failed", "rolled_back"],
    // Lot C / C3: Claude Code's platform program was not the pinned one after
    // the install; the host undid the install like a failed step.
    ["cli_update_native_package_mismatch", "rolled_back"],
    // The pin is what the host installs; an equal installed version is "nothing newer".
    ["cli_update_version_unchanged", "no_newer_version"],
    ["cli_update_not_runnable", "no_newer_version"],
    // Only this one tells the person the rollback itself failed.
    ["cli_update_restore_failed", "restore_failed"],
    ["cli_update_package_preservation_failed", "try_again"],
    ["cli_update_executable_untrusted", "untrusted_install"],
    ["cli_update_npm_runtime_unavailable", "try_again"],
    ["cli_update_route_unavailable", "untrusted_install"],
    ["cli_update_self_check_failed:Timeout", "updater_unavailable"],
    ["cli_update_recheck_version_stale", "try_again"],
    // #138 (12 Oct 2026): only a known running copy or lock says "close your
    // terminals"; everything else names no cause.
    ["cli_update_cli_in_use", "in_use"],
    ["cli_update_file_identity_changed", "in_use"],
    ["cli_update_busy", "try_again"],
    ["cli_update_failed", "try_again"],
    ["something_nobody_emits", "try_again"],
    ["", "try_again"],
    [null, "try_again"],
    ["__proto__", "try_again"],
  ] as const
  for (const [code, expected] of expectations) {
    assert.equal(classifyCodevalancheDesktopCliUpdateFailure(code), expected, String(code))
  }
})

test("the host refusal envelope may carry a bounded step diagnostic and nothing else", () => {
  // Byte-for-byte what the fixed host printed on 23 Sep 2026 when another
  // process held <prefix>\gemini open during a real 0.59.0 -> 0.60.0 update.
  const measured = JSON.parse(String.raw`{"ok":false,"code":"cli_update_command_failed","diagnostic":{"step":"install","exitCode":-4082,"stderrTail":"npm error code EBUSY\nnpm error syscall rename\nnpm error path <prefix>\\gemini\nnpm error dest <prefix>\\.gemini-r4vtePSL\nnpm error errno -4082\nnpm error EBUSY: resource busy or locked, rename '<prefix>\\gemini' -> '<prefix>\\.gemini-r4vtePSL'"}}`)
  const read = readCodevalancheDesktopCliUpdateHostEnvelope(measured)
  assert.ok(read && read.ok === false)
  assert.equal(read.code, "cli_update_command_failed")
  assert.deepEqual(read.diagnostic, measured.diagnostic)

  assert.deepEqual(
    readCodevalancheDesktopCliUpdateHostEnvelope({ ok: false, code: "cli_update_download_failed" }),
    { ok: false, code: "cli_update_download_failed" },
  )
  assert.deepEqual(
    readCodevalancheDesktopCliUpdateHostEnvelope({ ok: true, beforeVersion: "0.59.0", afterVersion: "0.60.0" }),
    { ok: true, beforeVersion: "0.59.0", afterVersion: "0.60.0" },
  )

  const withDiagnostic = (diagnostic: unknown) => ({ ...measured, diagnostic })
  for (const [name, hostile] of [
    ["an undeclared top-level field", { ...measured, command: "anything" }],
    ["a code the host never prints", { ...measured, code: "cli_update_trust_me" }],
    ["an undeclared diagnostic field", withDiagnostic({ ...measured.diagnostic, command: "anything" })],
    ["a step the host never runs", withDiagnostic({ ...measured.diagnostic, step: "shell" })],
    ["a fractional exit code", withDiagnostic({ ...measured.diagnostic, exitCode: 1.5 })],
    ["an exit code outside i32", withDiagnostic({ ...measured.diagnostic, exitCode: 2 ** 40 })],
    ["a tail over the host's bound", withDiagnostic({ ...measured.diagnostic, stderrTail: "x".repeat(1001) })],
    ["a diagnostic that is not an object", withDiagnostic("EBUSY")],
    ["a null diagnostic", withDiagnostic(null)],
  ] as const) {
    assert.equal(readCodevalancheDesktopCliUpdateHostEnvelope(hostile), null, name)
  }
  // A step that was killed before exiting has no exit code, honestly.
  assert.ok(readCodevalancheDesktopCliUpdateHostEnvelope(withDiagnostic({ ...measured.diagnostic, exitCode: null })))
})
