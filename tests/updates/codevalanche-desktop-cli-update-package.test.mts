import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { access, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import type { TestContext } from "node:test"

import {
  HARNESS_UPDATE_SCRATCH_ROOT,
  ensurePlainProbeDirectory,
  resolveProbeOutputRoot,
  safeRemoveProbeTree,
} from "../../scripts/probes/harness-update/common.mjs"

test("the CLI update package is the host alone: no npm runtime, no Node, no probe build", async () => {
  const prepareSource = await readFile(path.join(process.cwd(), "scripts/prepare-codevalanche-cli-update-package.mjs"), "utf8")
  assert.match(prepareSource, /\["build", "--release", "-p", "codevalanche-cli-update"\]/u)
  assert.match(prepareSource, /format: "codevalanche-cli-update-package\/v1"/u)
  assert.doesNotMatch(prepareSource, /npm-runtime|node\.exe|--self-check|probe-registry|runtimeManifest/u)
  assert.doesNotMatch(prepareSource, /rmSync\([^\n]*recursive/u)
  await assert.rejects(access(path.join(process.cwd(), "scripts/codevalanche-cli-update-runtime-package.mjs")))
})

// The probe scratch root is the Windows path C:\cvw\harness-update-scratch and the probe tooling runs only
// on Windows. Off Windows that root is not an absolute path, so every probe root is refused before anything
// is created; there the cleanup law (which is platform-independent) runs inside a private temporary root.
const windowsProbeHost = process.platform === "win32"

async function createProbeScratchRoot(t: TestContext): Promise<string> {
  if (windowsProbeHost) return HARNESS_UPDATE_SCRATCH_ROOT
  const root = await mkdtemp(path.join(os.tmpdir(), "codevalanche-probe-scratch-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test("probe artifacts stay under C scratch and cleanup refuses reparse trees", async (t) => {
  const scratchRoot = await createProbeScratchRoot(t)
  const testRoot = path.join(scratchRoot, `package-path-test-${randomUUID()}`)
  await mkdir(testRoot, { recursive: true })
  t.after(async () => {
    if (await access(testRoot).then(() => true, () => false)) {
      await safeRemoveProbeTree(scratchRoot, testRoot)
    }
  })
  const probeRoot = path.join(testRoot, "probe-run")
  let outputRoot: string
  if (windowsProbeHost) {
    outputRoot = resolveProbeOutputRoot(probeRoot)
    assert.equal(
      outputRoot,
      path.join(probeRoot, "output", "runtime", "cli-update"),
    )
    const outsideScratch = path.join(path.dirname(HARNESS_UPDATE_SCRATCH_ROOT), "outside-probe-root")
    assert.throws(() => resolveProbeOutputRoot(outsideScratch), /harness_probe_root_outside_scratch/u)
    assert.throws(() => resolveProbeOutputRoot(HARNESS_UPDATE_SCRATCH_ROOT), /harness_probe_root_outside_scratch/u)
  } else {
    // No output root is ever resolved off Windows: the Windows scratch root is refused, and so is any other.
    assert.throws(() => resolveProbeOutputRoot(path.join(HARNESS_UPDATE_SCRATCH_ROOT, "probe-run")), /harness_probe_root_absolute_required/u)
    assert.throws(() => resolveProbeOutputRoot(probeRoot), /harness_probe_root_outside_scratch/u)
    outputRoot = path.join(probeRoot, "output", "runtime", "cli-update")
  }

  await ensurePlainProbeDirectory(outputRoot, probeRoot)
  const outside = path.join(testRoot, "outside")
  const candidate = path.join(outputRoot, "runtime-data")
  await mkdir(outside)
  await mkdir(candidate)
  await writeFile(path.join(outside, "preserve.txt"), "outside survives")
  const junction = path.join(candidate, "linked")
  await symlink(outside, junction, "junction")
  // The refusal names the entry it met, so a runner's log says what to look at.
  assert.throws(() => safeRemoveProbeTree(probeRoot, candidate), (error: Error) => error.message === `harness_probe_reparse_refused:link:${junction}`)
  assert.equal(await readFile(path.join(outside, "preserve.txt"), "utf8"), "outside survives")
  assert.equal(await access(junction).then(() => true, () => false), true)
  await unlink(junction)
  assert.equal(safeRemoveProbeTree(probeRoot, candidate), true)
  assert.equal(await access(candidate).then(() => true, () => false), false)
})

// Robot run 38076293208 (10 Oct 2026): Windows planted INetCache\Content.IE5 -> INetCache\IE in the
// fresh probe profile on a GitHub-hosted runner, and the cleanup refused it, failing the Gemini probe host.
test("cleanup removes links that point back inside the tree as links, never following them", async (t) => {
  const scratchRoot = await createProbeScratchRoot(t)
  const testRoot = path.join(scratchRoot, `package-link-test-${randomUUID()}`)
  await mkdir(testRoot, { recursive: true })
  t.after(async () => {
    if (await access(testRoot).then(() => true, () => false)) await safeRemoveProbeTree(scratchRoot, testRoot)
  })
  const tree = path.join(testRoot, "prepare-build")
  const cache = path.join(tree, "home", "AppData", "Local", "Microsoft", "Windows", "INetCache")
  await mkdir(path.join(cache, "IE"), { recursive: true })
  await writeFile(path.join(cache, "IE", "entry.dat"), "cache entry")
  await symlink(path.join(cache, "IE"), path.join(cache, "Content.IE5"), "junction")
  await symlink(tree, path.join(cache, "loop"), "junction")
  const sibling = path.join(testRoot, "sibling")
  await mkdir(sibling)
  await writeFile(path.join(sibling, "keep.txt"), "sibling survives")
  assert.equal(safeRemoveProbeTree(testRoot, tree), true)
  assert.equal(await access(tree).then(() => true, () => false), false)
  assert.equal(await readFile(path.join(sibling, "keep.txt"), "utf8"), "sibling survives")
  // A link out of the tree being removed is still refused, even when it stays inside the allowed root.
  const second = path.join(testRoot, "second")
  await mkdir(second)
  const outward = path.join(second, "to-sibling")
  await symlink(sibling, outward, "junction")
  assert.throws(() => safeRemoveProbeTree(testRoot, second), (error: Error) => error.message === `harness_probe_reparse_refused:link:${outward}`)
  assert.equal(await readFile(path.join(sibling, "keep.txt"), "utf8"), "sibling survives")
  await unlink(outward)
})
