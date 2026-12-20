import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"
import { hashTestFile } from "../_helpers/codevalancheTestSandboxSweep.mjs"

const root = process.cwd()
const sweepUrl = pathToFileURL(path.join(root, "tests/_helpers/codevalancheTestSandboxSweep.mjs")).href
const probeUrl = pathToFileURL(path.join(root, "tests/_helpers/codevalancheTestSandboxProbe.mts")).href

test("sandbox pin reobserves a legacy clean receipt with unchanged test bytes", () => {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "cv-a12-sandbox-freshness-")).replaceAll("\\", "/")
  try {
    mkdirSync(path.posix.join(scratch, "tests"))
    const file = "tests/current.test.mts"
    writeFileSync(path.posix.join(scratch, file), `import test from "node:test"; import {writeFileSync} from "node:fs"; import path from "node:path"; test("real poisoned write", () => {writeFileSync(path.join(process.env.APPDATA, "unexpected-state.json"), "synthetic")})`)
    const manifest = path.posix.join(scratch, "sweep.json")
    writeFileSync(manifest, JSON.stringify({ files: { [file]: {
      verdict: "clean", hash: hashTestFile(path.posix.join(scratch, file)), testsRun: 1, exitCode: 0, escapes: [],
    } } }))
    const preload = path.posix.join(scratch, "pin-fixture.mjs")
    writeFileSync(preload, `
import { registerHooks } from "node:module"
registerHooks({ load(url, context, nextLoad) {
  if (url === ${JSON.stringify(sweepUrl)}) return {format: "module", shortCircuit: true, source: \`
    export * from ${JSON.stringify(sweepUrl + "?actual-sweep")}
    export const SWEEP_MANIFEST_PATH = ${JSON.stringify(manifest)}
    export function listTestFiles() { return [${JSON.stringify(path.posix.join(scratch, file))}] }
    export function toRepoRelative() { return ${JSON.stringify(file)} }
  \`}
  if (url === ${JSON.stringify(probeUrl)}) return {format: "module", shortCircuit: true, source: \`
    import {runUnderPoisonedAmbient as actual} from ${JSON.stringify(probeUrl + "?actual-probe")}
    export {describeEscapes} from ${JSON.stringify(probeUrl + "?actual-probe")}
    export const REPO_ROOT = ${JSON.stringify(scratch)}
    export function runUnderPoisonedAmbient(file, options) { return actual(${JSON.stringify(path.posix.join(scratch, file))}, options) }
  \`}
  return nextLoad(url, context)
}})
`)
    const env = { ...process.env }
    delete env.NODE_TEST_CONTEXT
    const child = spawnSync(process.execPath, ["--experimental-strip-types", "--import", pathToFileURL(preload).href,
      "--test", "--test-name-pattern=every test file keeps", "tests/codevalanche-desktop-test-isolation-sandbox-pin.test.mts"],
    { cwd: root, encoding: "utf8", env, windowsHide: true })
    assert.equal(child.error, undefined)
    assert.equal(child.status, 1, child.stdout + child.stderr)
    assert.match(child.stdout + child.stderr, /unexpected-state\.json/)
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})



test("sweep identities invalidate material inputs and retain unrelated prose reuse", async () => {
  const { captureSandboxSweepInputs, canReuseSandboxSweepEntry } = await import("../_helpers/codevalancheTestSandboxInputs.mjs")
  const scratch = mkdtempSync(path.join(os.tmpdir(), "cv-a12-input-identity-"))
  try {
    const initialized = spawnSync("git", ["init", "--quiet", scratch], { cwd: root, encoding: "utf8", windowsHide: true })
    assert.equal(initialized.status, 0, initialized.stderr)
    for (const dir of ["lib", "tests/_helpers", "docs", "desktop/native/target/release"]) mkdirSync(path.join(scratch, dir), { recursive: true })
    writeFileSync(path.join(scratch, ".gitignore"), "**/target/\n")
    writeFileSync(path.join(scratch, "lib/resolver.ts"), "export const location = 'isolated'\n")
    writeFileSync(path.join(scratch, "tests/current.test.mts"), "import '../lib/resolver.ts'\n")
    writeFileSync(path.join(scratch, "desktop/native/target/release/authority.exe"), "original synthetic bytes")
    const capture = () => captureSandboxSweepInputs({ root: scratch, env: {} })
    const inputs = capture()
    assert.ok(inputs, "the synthetic input graph must be captured, not treated as unknown")
    const receipt = { hash: "unchanged-test", inputs }
    assert.equal(canReuseSandboxSweepEntry(receipt, "unchanged-test", capture()), true)
    writeFileSync(path.join(scratch, "docs/notes.md"), "unrelated prose\n")
    writeFileSync(path.join(scratch, "tests/_helpers/codevalanche-test-isolation-sweep.json"), '{"newEvidence":true}')
    assert.equal(canReuseSandboxSweepEntry(receipt, "unchanged-test", capture()), true, "writing evidence must not invalidate its own source identity")
    writeFileSync(path.join(scratch, "lib/resolver.ts"), "export const location = 'ambient'\n")
    assert.equal(canReuseSandboxSweepEntry(receipt, "unchanged-test", capture()), false)
    writeFileSync(path.join(scratch, "lib/resolver.ts"), "export const location = 'isolated'\n")
    writeFileSync(path.join(scratch, "desktop/native/target/release/authority.exe"), "replaced synthetic bytes")
    assert.equal(canReuseSandboxSweepEntry(receipt, "unchanged-test", capture()), false, "ignored native outputs are material inputs")
    assert.equal(canReuseSandboxSweepEntry(receipt, "changed-test", inputs), false)
    assert.equal(canReuseSandboxSweepEntry(receipt, "unchanged-test", { ...inputs, platform: { ...inputs.platform, node: "other-runtime" } }), false)
    assert.equal(canReuseSandboxSweepEntry(receipt, "unchanged-test", { ...inputs, platform: { ...inputs.platform, name: "other-platform" } }), false)
    assert.equal(canReuseSandboxSweepEntry(receipt, "unchanged-test", null), false)
    assert.equal(canReuseSandboxSweepEntry({ hash: "unchanged-test" }, "unchanged-test", inputs), false)
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test("ignored native authority outputs outside desktop still invalidate sweep reuse", async () => {
  const { captureSandboxSweepInputs, canReuseSandboxSweepEntry } = await import("../_helpers/codevalancheTestSandboxInputs.mjs")
  const scratch = mkdtempSync(path.join(os.tmpdir(), "cv-a12-native-output-"))
  try {
    const initialized = spawnSync("git", ["init", "--quiet", scratch], { cwd: root, encoding: "utf8", windowsHide: true })
    assert.equal(initialized.status, 0, initialized.stderr)
    mkdirSync(path.join(scratch, "runtime-output"))
    writeFileSync(path.join(scratch, ".gitignore"), "runtime-output/\n")
    const native = path.join(scratch, "runtime-output", "authority.exe")
    writeFileSync(native, "first synthetic binary")
    const inputs = captureSandboxSweepInputs({ root: scratch, env: {} })
    assert.ok(inputs)
    writeFileSync(native, "changed synthetic binary")
    assert.equal(canReuseSandboxSweepEntry({ hash: "test", inputs }, "test", captureSandboxSweepInputs({ root: scratch, env: {} })), false)
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test("an unobserved configured native authority cannot authorize cached clean", async () => {
  const { captureSandboxSweepInputs } = await import("../_helpers/codevalancheTestSandboxInputs.mjs")
  assert.equal(captureSandboxSweepInputs({ root, env: { CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH: "unobserved-authority" } }), null)
})

test("native authority override detection respects Windows environment name casing", async () => {
  const { captureSandboxSweepInputs } = await import("../_helpers/codevalancheTestSandboxInputs.mjs")
  const scratch = mkdtempSync(path.join(os.tmpdir(), "cv-a12-env-authority-"))
  try {
    const initialized = spawnSync("git", ["init", "--quiet", scratch], { cwd: root, encoding: "utf8", windowsHide: true })
    assert.equal(initialized.status, 0, initialized.stderr)
    assert.ok(captureSandboxSweepInputs({ root: scratch, env: {} }))
    for (const key of ["CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH", "codevalanche_desktop_kernel_host_path"]) {
      assert.equal(captureSandboxSweepInputs({ root: scratch, env: { [key]: "unobserved authority" } }), null)
    }
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test("tracked hook and other source roots invalidate unchanged test receipts without widening other source consumers", async () => {
  const { captureSandboxSweepInputs, canReuseSandboxSweepEntry } = await import("../_helpers/codevalancheTestSandboxInputs.mjs")
  const { buildReviewedSurfaceIdentity } = await import("../../scripts/super-regression/lib/reviewed-surface.mjs")
  const scratch = mkdtempSync(path.join(os.tmpdir(), "cv-a12-review-source-roots-"))
  try {
    for (const args of [["init", "--quiet", scratch]]) {
      const result = spawnSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true })
      assert.equal(result.status, 0, result.stderr)
    }
    for (const directory of ["hooks", "support", "tests"]) mkdirSync(path.join(scratch, directory))
    const hook = path.join(scratch, "hooks/useLocator.ts")
    const other = path.join(scratch, "support/location.ts")
    writeFileSync(hook, "export const locator = 'isolated'\n")
    writeFileSync(other, "export const location = 'isolated'\n")
    writeFileSync(path.join(scratch, "tests/current.test.mts"), "import '../hooks/useLocator.ts'; import '../support/location.ts'\n")
    const tracked = spawnSync("git", ["add", "hooks", "support", "tests"], { cwd: scratch, encoding: "utf8", windowsHide: true })
    assert.equal(tracked.status, 0, tracked.stderr)
    const inputs = captureSandboxSweepInputs({ root: scratch, env: {} })
    assert.ok(inputs)
    const receipt = { hash: "unchanged-test", inputs }
    const otherConsumer = buildReviewedSurfaceIdentity({ rootDir: scratch })
    writeFileSync(hook, "export const locator = 'ambient'\n")
    assert.equal(canReuseSandboxSweepEntry(receipt, "unchanged-test", captureSandboxSweepInputs({ root: scratch, env: {} })), false)
    assert.deepEqual(buildReviewedSurfaceIdentity({ rootDir: scratch }), otherConsumer, "the default consumer keeps its existing source policy")
    writeFileSync(hook, "export const locator = 'isolated'\n")
    writeFileSync(other, "export const location = 'ambient'\n")
    assert.equal(canReuseSandboxSweepEntry(receipt, "unchanged-test", captureSandboxSweepInputs({ root: scratch, env: {} })), false)
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})

test("external packaged resources selected by the real resolver stay unknown to sweep reuse", async () => {
  const { captureSandboxSweepInputs, canReuseSandboxSweepEntry } = await import("../_helpers/codevalancheTestSandboxInputs.mjs")
  const { resolveCodevalancheKernelHostPath } = await import("../../lib/desktop/codevalancheKernelHostPath.ts")
  const { CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH_ENV: CODEVALANCHE_PACKAGED_RESOURCES_PATH_ENV } = await import("../../lib/desktop/codevalancheDesktopSidecarLaunchEnvironment.ts")
  const { readWindowsEnvValue } = await import("../../scripts/codevalanche-desktop-build-env.mjs")
  const scratch = mkdtempSync(path.join(os.tmpdir(), "cv-a12-review-packaged-resources-"))
  try {
    const repository = path.join(scratch, "repository"), resources = path.join(scratch, "external-resources")
    mkdirSync(repository)
    const initialized = spawnSync("git", ["init", "--quiet", repository], { cwd: root, encoding: "utf8", windowsHide: true })
    assert.equal(initialized.status, 0, initialized.stderr)
    const binary = path.join(resources, "runtime", "kernel-host", "codevalanche-native-host.exe")
    mkdirSync(path.dirname(binary), { recursive: true })
    writeFileSync(binary, "synthetic packaged authority one")
    assert.ok(captureSandboxSweepInputs({ root: repository, env: {} }))
    assert.equal(resolveCodevalancheKernelHostPath({ env: {}, resourcesPath: resources, repoRoot: repository, platform: "win32" }), binary)
    assert.equal(captureSandboxSweepInputs({ root: repository, env: {}, resourcesPath: resources }), null)
    for (const key of [CODEVALANCHE_PACKAGED_RESOURCES_PATH_ENV, CODEVALANCHE_PACKAGED_RESOURCES_PATH_ENV.toLowerCase()]) {
      const declared = { [key]: resources }
      const windowsEnv = new Proxy(declared, { get(target, property) {
        return typeof property === "string" ? readWindowsEnvValue(target, property) : Reflect.get(target, property)
      } })
      assert.equal(resolveCodevalancheKernelHostPath({ env: windowsEnv, repoRoot: repository, platform: "win32" }), binary)
      const before = captureSandboxSweepInputs({ root: repository, env: windowsEnv })
      assert.equal(before, null, "a configured packaged authority outside the observed tree has no reusable proof")
      writeFileSync(binary, "synthetic packaged authority two")
      const after = captureSandboxSweepInputs({ root: repository, env: windowsEnv })
      assert.equal(canReuseSandboxSweepEntry({ hash: "fixed-test", inputs: before }, "fixed-test", after), false)
    }
  } finally { rmSync(scratch, { recursive: true, force: true }) }
})
