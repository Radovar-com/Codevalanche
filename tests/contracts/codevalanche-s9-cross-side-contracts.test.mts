import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { isCodevalancheDesktopCliUpdateRouteShape } from "../../lib/desktop/codevalancheDesktopCliQualification.ts"
import { isCodevalancheDesktopHostCliUpdateProgressEvent as progressReader,
  isCodevalancheDesktopHostCliUpdateResult as resultReader,
  isCodevalancheDesktopHostCliUpdateStateResult as stateReader } from "../../lib/desktop/host-contract/codevalancheDesktopHostCliUpdateSchemas.ts"
import { CODEVALANCHE_KERNEL_BULK_PROTOCOL_VERSION, CODEVALANCHE_KERNEL_BULK_CHUNK_BYTES,
  CODEVALANCHE_KERNEL_MAX_TRANSFER_BYTES, CODEVALANCHE_KERNEL_MAX_FRAME_BYTES,
  planCodevalancheKernelBulkTransfer, readCodevalancheKernelBulkAck } from "../../lib/desktop/codevalancheNativeKernelClient.ts"

const frame = { schema: "codevalanche.desktop.cli-update-progress@2", cliId: "claude",
  operationId: "codevalanche.cli-update/claude/1", sequence: 1, phase: "updating",
  routeKind: "claude_native_self_update", beforeVersion: "1.2.3", afterVersion: null,
  pendingRestart: false, error: null, updatedAt: 1772000000000 }
const updated = { ok: true, outcome: "updated", cliId: "claude", routeKind: "claude_native_self_update",
  beforeVersion: "1.2.3", afterVersion: "1.3.0", pendingRestart: false }

test("S9 CLI progress and structured results accept the same compatibility corpus on Rust and TS", () => {
  const errorCodes: ReadonlyArray<readonly [string, boolean]> = [
    ["K", true], ["s", true], ["CLI_update.K:s-42", true],
    ["K", true], ["ſ", true], ["cli_Kſ.K:s-42", true],
    ["K".repeat(160), true], ["K".repeat(161), false],
    ["ſ".repeat(160), true], ["ſ".repeat(161), false],
    ["Kſ".repeat(80), true], [`${"Kſ".repeat(80)}x`, false],
    ["K".repeat(160), true], ["K".repeat(161), false],
    ["", false], ["Å", false], ["ı", false], ["К", false], ["é", false], ["😀", false],
  ]
  const progress = [
    ...["validating", "updating", "rechecking", "complete", "failed"].map(phase => ({ name: phase, value: { ...frame, phase }, accepted: true })),
    ...errorCodes.map(([error, accepted], i) => ({ name: `error case ${i}`, value: { ...frame, phase: "failed", error }, accepted })),
    ...Object.keys(frame).map(key => { const value: Record<string, unknown> = { ...frame }; delete value[key]; return { name: `missing ${key}`, value, accepted: false } }),
    ...[{ sequence: 0 }, { sequence: 1.5 }, { sequence: 9007199254740992 }, { operationId: "bad\n" },
      { beforeVersion: "latest" }, { afterVersion: "1.2+a+b" }, { error: "bad error" }, { updatedAt: -1 },
      { pendingRestart: 1 }, { extra: true }, { schema: "codevalanche.desktop.cli-update-progress@1" }]
      .map((patch, i) => ({ name: `mutant ${i}`, value: { ...frame, ...patch }, accepted: false })),
  ]
  const responses = [
    { name: "updated", path: "cliUpdates.update", value: updated, accepted: true },
    // No "reverted" outcome on either side: there is no revert (owner, 11 Oct 2026).
    ...["claude"].flatMap(cliId => ["updated", "installed", "reverted"].map(outcome => ({
      name: `${cliId}/${outcome}`, path: "cliUpdates.update",
      value: { ...updated, cliId, routeKind: "claude_native_self_update", outcome, beforeVersion: outcome === "installed" ? null : "1.2.3" }, accepted: outcome !== "reverted",
    }))),
    { name: "staged restart", path: "cliUpdates.update", value: { ok: true, outcome: "pending_restart", cliId: "codex", routeKind: "codevalanche_release", pendingRestart: true, stagedVersion: "1.2.3" }, accepted: true },
    { name: "refusal", path: "cliUpdates.update", value: { ok: false, error: "cli_update_not_runnable" }, accepted: true },
    ...errorCodes.map(([error, accepted], i) => ({ name: `error result case ${i}`, path: "cliUpdates.update", value: { ok: false, error }, accepted })),
    { name: "state refusal", path: "cliUpdates.getState", value: { ok: false, error: "unauthorized_sender" }, accepted: true },
    { name: "state null", path: "cliUpdates.getState", value: null, accepted: true },
    ...[{ afterVersion: "latest" }, { beforeVersion: null }, { extra: 1 }, { cliId: "codex" }]
      .map((patch, i) => ({ name: `result mutant ${i}`, path: "cliUpdates.update", value: { ...updated, ...patch }, accepted: false })),
    ...[{}, { ok: true }, { ok: false }, { ok: false, error: "bad error" }].map((value, i) => ({ name: `refusal mutant ${i}`, path: "cliUpdates.update", value, accepted: false })),
    { name: "state forged", path: "cliUpdates.getState", value: { ok: true }, accepted: false },
  ]
  for (const item of progress) assert.equal(progressReader(item.value), item.accepted, item.name)
  for (const item of responses) assert.equal(item.path === "cliUpdates.getState" ? stateReader(item.value) : resultReader(item.value), item.accepted, item.name)
  const common = { schema: "codevalanche.desktop.cli-update-route@2", routeId: "fixture-route", fingerprint: "fixture-checksum",
    selectedExecutable: { path: "C:\\fixture\\cli.exe", version: "1.2.3" } }
  const documents = [
    { ...common, kind: "claude_native_self_update", cliId: "claude", evidence: { kind: "claude_native_install", officialInstallPath: "C:\\fixture\\cli.exe", canonicalExecutablePath: "C:\\fixture\\cli.exe", filesystemEntry: "regular_file", symbolicLink: false } },
    { ...common, kind: "codex_release_update", cliId: "codex", evidence: { kind: "codex_release_install", canonicalExecutablePath: "C:\\fixture\\codex.exe", filesystemEntry: "regular_file", symbolicLink: false } },
    { ...common, kind: "codevalanche_release", cliId: "codex", evidence: { kind: "codevalanche_bundled_codex", canonicalExecutablePath: "C:\\fixture\\codex.exe", pinnedCodexVersion: "1.2.3", codevalancheVersion: "2.3.4", applicationUpdateAuthority: "codevalanche_application_release", immediateCliReplacement: false } },
    { ...common, kind: "unavailable", cliId: "claude", reason: "not_installed", selectedExecutable: { path: null, version: null }, evidence: { kind: "refusal", detail: "not installed" } },
  ]
  const routes: { name: string; value: unknown; accepted: boolean }[] = []
  for (const document of documents) {
    routes.push({ name: document.kind, value: document, accepted: true })
    for (const target of [[], ["evidence"], ["selectedExecutable"]]) {
      const object = target.length ? document[target[0] as "evidence"] : document
      for (const key of [...Object.keys(object), "extra"]) {
        const value = structuredClone(document) as Record<string, any>
        const changed = target.length ? value[target[0]!] : value
        if (key === "extra") changed.extra = true; else delete changed[key]
        routes.push({ name: `${document.kind}/${target.join("/")}/${key}`, value, accepted: false })
      }
    }
    routes.push({ name: `${document.kind}/foreign cli`, value: { ...document, cliId: "foreign" }, accepted: false })
  }
  for (const route of routes) assert.equal(isCodevalancheDesktopCliUpdateRouteShape(route.value), route.accepted, route.name)
  const transfers = [Buffer.alloc(0), Buffer.from("\0Română 🦀\r\n"), Buffer.alloc(393216 + 17, 0xab)]
    .map((payload, i) => ({ frames: planCodevalancheKernelBulkTransfer(`ts-transfer-${i}`, "kernel-request", payload) }))
  const codes = ["too_large", "too_many_transfers", "duplicate_transfer", "unknown_transfer", "invalid_transfer_id", "invalid_digest", "out_of_order", "malformed_chunk", "chunk_too_large", "size_overrun", "size_underrun", "digest_mismatch", "aborted"]
  const acks = codes.map(code => ({ name: code, value: { type: "bulk_refused", transfer: "t", code, detail: "Română 🦀" }, accepted: true }))
  const badAcks = [
    { type: "bulk_refused", transfer: "t", code: "invented", detail: "x" },
    { type: "bulk_progress", transfer: "t", seq: 4294967296, receivedBytes: 1 },
    { type: "bulk_accepted", transfer: "t", chunkBytes: 4294967296 },
  ].map((value, i) => ({ name: `ack mutant ${i}`, value, accepted: false }))
  for (const item of [...acks, ...badAcks]) assert.equal(readCodevalancheKernelBulkAck(item.value) !== null, item.accepted)
  const plan = planCodevalancheKernelBulkTransfer("t", "kernel-request", Buffer.from("abc"))
  const begin = plan[0]!, chunk = plan[1]!, end = plan[2]!
  const refusals = [
    { frames: [{ ...begin, totalBytes: CODEVALANCHE_KERNEL_MAX_TRANSFER_BYTES + 1 }], code: "too_large", fatal: false, inFlight: 0 },
    { frames: [{ ...begin, sha256: "invalid" }], code: "invalid_digest", fatal: false, inFlight: 0 },
    { frames: [begin, begin], code: "duplicate_transfer", fatal: false, inFlight: 1 },
    { frames: [end], code: "unknown_transfer", fatal: false, inFlight: 0 },
    { frames: [begin, { ...chunk, seq: 1 }], code: "out_of_order", fatal: true, inFlight: 0 },
    { frames: [begin, { ...chunk, data: "??==" }], code: "malformed_chunk", fatal: false, inFlight: 0 },
    { frames: [{ ...begin, chunkBytes: 1 }, chunk], code: "chunk_too_large", fatal: true, inFlight: 0 },
    { frames: [{ ...begin, totalBytes: 2 }, chunk], code: "size_overrun", fatal: true, inFlight: 0 },
    { frames: [begin, end], code: "size_underrun", fatal: false, inFlight: 0 },
    { frames: [{ ...begin, sha256: "0".repeat(64) }, chunk, end], code: "digest_mismatch", fatal: false, inFlight: 0 },
    { frames: [begin, { type: "bulk_abort", transfer: "t", reason: "cancel 🦀" }], code: "aborted", fatal: false, inFlight: 0 },
  ]
  const temp = mkdtempSync(path.join(os.tmpdir(), "codevalanche-s9-"))
  try {
    const input = path.join(temp, "input.json"), output = path.join(temp, "output.json")
    writeFileSync(input, JSON.stringify({ progress, responses, routes, transfers, acks: [...acks, ...badAcks], refusals }))
    const cargoHome = process.env.CARGO_HOME || path.join(os.homedir(), ".cargo")
    const run = spawnSync(path.join(cargoHome, "bin", process.platform === "win32" ? "cargo.exe" : "cargo"), ["test", "--offline", "--locked", "-j2", "-p", "codevalanche-native-protocol", "--test", "s9_contract_probe", "s9_cross_side_corpus"], {
      cwd: path.resolve("desktop/native/rust"), encoding: "utf8", windowsHide: true,
      env: { ...process.env, CARGO_HOME: cargoHome, CARGO_NET_OFFLINE: "true",
        CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR || path.join(os.tmpdir(), "codevalanche-s9-contract-target"), CODEVALANCHE_S9_CORPUS_IN: input, CODEVALANCHE_S9_CORPUS_OUT: output },
    })
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`)
    const result = JSON.parse(readFileSync(output, "utf8"))
    assert.equal(result.version, CODEVALANCHE_KERNEL_BULK_PROTOCOL_VERSION)
    assert.equal(result.chunkBytes, CODEVALANCHE_KERNEL_BULK_CHUNK_BYTES)
    assert.equal(result.maxTransferBytes, CODEVALANCHE_KERNEL_MAX_TRANSFER_BYTES)
    assert.equal(result.frameBytes, CODEVALANCHE_KERNEL_MAX_FRAME_BYTES)
    for (const acks of result.transfers) for (const ack of acks) assert.deepEqual(readCodevalancheKernelBulkAck(ack), ack)
    for (const ack of result.refusals) assert.deepEqual(readCodevalancheKernelBulkAck(ack), ack)
    assert.deepEqual(result.rustFrames, planCodevalancheKernelBulkTransfer("rust-transfer", "kernel-request", Buffer.from("\0Română 🦀\r\n")))
  } finally { rmSync(temp, { recursive: true, force: true }) }
})

test("S9 bulk acknowledgement reader refuses wire codes and integers that Serde refuses", () => {
  for (const value of [
    { type: "bulk_refused", transfer: "t", code: "invented", detail: "x" },
    { type: "bulk_refused", transfer: "t", code: "bad\ncode", detail: "x" },
    { type: "bulk_progress", transfer: "t", seq: 4294967296, receivedBytes: 1 },
    { type: "bulk_accepted", transfer: "t", chunkBytes: 4294967296 },
  ]) assert.equal(readCodevalancheKernelBulkAck(value), null, JSON.stringify(value))
})
