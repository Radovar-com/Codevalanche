import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"

import { getEnvironment } from "../../lib/config/environment.ts"

const env = getEnvironment()
const originalArch = env.CODEVALANCHE_DESKTOP_WINDOWS_ARCH
test.after(() => {
  if (originalArch === undefined) delete env.CODEVALANCHE_DESKTOP_WINDOWS_ARCH
  else env.CODEVALANCHE_DESKTOP_WINDOWS_ARCH = originalArch
})
env.CODEVALANCHE_DESKTOP_WINDOWS_ARCH = "arm64"
const arm64Root = () => getEnvironment().CODEVALANCHE_CODEX_ARM64_ROOT || "node_modules/@openai/codex-win32-arm64"
const payload = await import("../../scripts/codevalanche-desktop-tauri-payload.mjs")
test("cross-building on x64 stages the native ARM64 ONNX library and its runtime", () => {
  const map = payload.CODEVALANCHE_DESKTOP_TAURI_RESOURCE_MAP
  const destination = "resources/runtime/onnxruntime/aarch64-pc-windows-msvc/lib/"
  assert.equal(map["../../node_modules/onnxruntime-node/bin/napi-v6/win32/arm64/onnxruntime.dll"], destination + "onnxruntime.dll")
  assert.ok(Object.values(map).includes(destination + "vcruntime140.dll"))
  assert.ok(!JSON.stringify(map).includes("x86_64-pc-windows-msvc"))
})

test("Windows ARM64 build has an explicit manual runner", () => {
  const workflow = readFileSync(".github/workflows/codevalanche-desktop-crossplatform-build.yml", "utf8")
  assert.ok(workflow.includes("windows-11-arm"))
  assert.ok(workflow.includes("workflow_dispatch:"))
  assert.doesNotMatch(workflow, /^  (?:push|pull_request):/m)
})

test("the pinned Codex ARM64 package binds the lock, descriptor and all helpers", async (t) => {
  const { readPinnedCodexPackageContract } = await import("../../scripts/prepare-codevalanche-codex-cli-package.mjs")
  const { realpathSync, existsSync } = await import("node:fs")
  const { join } = await import("node:path")
  const { default: lock } = await import("../../package-lock.json", { with: { type: "json" } })
  const descriptor = JSON.parse(readFileSync("desktop/runtime-packs/codex-cli-0.156.1-win32-arm64.codevalanche-runtime-pack.json"))
  assert.equal(descriptor.packId, "codex-cli-win32-arm64")
  assert.deepEqual(descriptor.arch, ["arm64"])
  const root = arm64Root()
  if (!existsSync(root)) return t.diagnostic("Cross package absent. Verified descriptor only.")
  const contract = readPinnedCodexPackageContract({ nodeModulesRoot: realpathSync("node_modules") })
  assert.equal(contract.targetTriple, "aarch64-pc-windows-msvc")
  assert.equal(contract.platformIntegrity, lock.packages["node_modules/@openai/codex-win32-arm64"].integrity)
  assert.equal(realpathSync(contract.vendorRoot), realpathSync(join(root, "vendor", contract.targetTriple)))
})

test("the ARM64 llama.cpp pack includes the CPU backend and OpenMP runtime", () => {
  const pack = JSON.parse(readFileSync("desktop/runtime-packs/llama-cpp-b12977-arm64.codevalanche-runtime-pack.json"))
  assert.deepEqual(pack.arch, ["arm64"])
  assert.deepEqual(pack.accelerators, ["cpu"])
  for (const name of ["ggml-cpu.dll", "libomp.dll", "llama-server.exe", "llama-server-impl.dll", "llama-common.dll", "mtmd.dll"]) {
    assert.ok(pack.payload.some(({ file }) => file === name), name)
  }
})

test("a foreign binary is rejected outside the exact x64 emulation list", async () => {
  const { classifyWindowsBinary, windowsTarget } = await import("../../scripts/codevalanche-desktop-windows-target.mjs")
  const header = Buffer.alloc(128)
  header.write("MZ")
  header.writeUInt32LE(64, 60)
  header.write("PE", 64)
  header.writeUInt16LE(0x8664, 68)
  assert.equal(classifyWindowsBinary("resources/runtime/whisper-server/whisper-server.exe", header, "arm64"), "emulated-x64")
  for (const name of ["Codevalanche.exe", "resources/runtime/whisper-server/foreign.dll", "resources/runtime/codex-cli/bin/codex.exe"]) {
    assert.throws(() => classifyWindowsBinary(name, header, "arm64"), /architecture/)
  }
  assert.equal(classifyWindowsBinary("Codevalanche.exe", header, "x64"), "x64")
  header.writeUInt16LE(0xaa64, 68)
  assert.equal(classifyWindowsBinary("Codevalanche.exe", header, "arm64"), "arm64")
  assert.throws(() => classifyWindowsBinary("Codevalanche.exe", header, "x64"), /architecture/)
  assert.throws(() => classifyWindowsBinary("bad.dll", Buffer.alloc(32), "arm64"), /invalid_pe/)
  assert.throws(() => windowsTarget({ CODEVALANCHE_DESKTOP_WINDOWS_ARCH: "arm64", CARGO_BUILD_TARGET: "x86_64-pc-windows-msvc" }))
})

test("cross builds cannot claim the native engine boot or release qualification", async () => {
  const { resolveCodevalancheDesktopTauriReleaseBindingState: binding } =
    await import("../../scripts/codevalanche-desktop-tauri-release-binding.mjs")
  assert.equal(binding({ crossCompile: true }).releaseBindable, false)
  assert.equal(binding({ crossCompile: false }).releaseBindable, true)
})

test("ARM64 Codex packages the native runtime imported by rg.exe beside it", async (t) => {
  const { existsSync, mkdtempSync, rmSync, realpathSync } = await import("node:fs")
  const { join } = await import("node:path")
  const { tmpdir } = await import("node:os")
  const root = arm64Root()
  if (!existsSync(root) || process.platform !== "win32") return t.skip("Requires Windows and the ARM64 vendor tree")
  const { prepareCodevalancheCodexCliPackage } = await import("../../scripts/prepare-codevalanche-codex-cli-package.mjs")
  const { assertCodevalancheDesktopVcRuntime } = await import("../../scripts/codevalanche-desktop-vc-runtime.mjs")
  const { verifyCodevalancheDesktopCodexCliPayload } = await import("../../scripts/verify-codevalanche-desktop-codex-cli-payload.mjs")
  const dir = mkdtempSync(join(tmpdir(), "arm-rg-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const outputRoot = join(dir, "codex-cli")
  prepareCodevalancheCodexCliPackage({ nodeModulesRoot: realpathSync("node_modules"), outputRoot })
  assertCodevalancheDesktopVcRuntime(outputRoot)
  const receipt = verifyCodevalancheDesktopCodexCliPayload({ packageRoot: outputRoot })
  assert.ok(receipt.ok, JSON.stringify(receipt.failures))
})
