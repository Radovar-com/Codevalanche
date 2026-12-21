import assert from "node:assert/strict"
import { access, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import { disposeAllKernelHosts } from "../../lib/desktop/codevalancheNativeKernelHostPool.ts"
import { writeFileAtomic } from "../../lib/codevalanche/workspace/workspaceAtomicWrite.ts"

test("workspace atomic publication belongs solely to the Rust filesystem substrate behind the pooled host", async () => {
  const [wrapper, request, capability, kernels, sweepKernel, atomicKernel] = await Promise.all([
    readFile("lib/codevalanche/workspace/workspaceAtomicWrite.ts", "utf8"),
    readFile("desktop/native/rust/kernel/codevalanche-host-api/src/request.rs", "utf8"),
    readFile("desktop/native/rust/kernel/codevalanche-host-api/src/capability.rs", "utf8"),
    readFile("desktop/native/rust/codevalanche-native-host/src/kernels.rs", "utf8"),
    readFile("desktop/native/rust/kernel/codevalanche-fs-journal/src/sweep.rs", "utf8"),
    readFile("desktop/native/rust/kernel/codevalanche-fs-journal/src/atomic.rs", "utf8"),
  ])

  assert.match(wrapper, /requestFromKernelHost/u)
  assert.match(wrapper, /type:\s*["']fsWriteAtomic["']/u)
  assert.doesNotMatch(wrapper, /node:fs|randomBytes|ATOMIC_RENAME|\.rename\(|\.sync\(\)/u)

  assert.match(request, /FsWriteAtomic/u)
  assert.match(capability, /HostRequest::FsWriteAtomic[\s\S]*KernelCapability::WorkspaceWrite/u)
  assert.match(kernels, /ContainedFs::open/u)
  assert.match(kernels, /\.stage_write\(/u)
  assert.match(kernels, /\.commit\(\)/u)
  assert.match(atomicKernel, /publish\(self\)\?;[\s\S]*capability::sync_dir\(parent, &self\.parent\)\?/u)
  assert.match(kernels, /HostRequest::FsWriteAtomic/u)
  const generated = await readFile("lib/generated/contracts/host-api-selected/selected-operations.ts", "utf8")
  assert.match(generated, /readonly type: ["']fsWriteAtomic["']/u)

  assert.match(wrapper, /type:\s*["']fsSweepAtomicTemps["']/u)
  assert.match(request, /FsSweepAtomicTemps/u)
  assert.match(capability, /HostRequest::FsSweepAtomicTemps[\s\S]*KernelCapability::WorkspaceWrite/u)
  assert.match(kernels, /sweep_atomic_temp_files/u)
  // The sweep refuses links and reparse points through the platform journal crate's sweep_link.
  assert.match(sweepKernel, /codevalanche_fs_journal_platform::sweep_link/u)
  assert.match(await readFile("desktop/native/rust/codevalanche-platform/journal/src/lib.rs", "utf8"), /FILE_ATTRIBUTE_REPARSE_POINT/u)
  assert.match(sweepKernel, /\.creator-contained-fs-partial-/u)
  await assert.rejects(access("lib/codevalanche/workspace/workspaceAtomicTempSweep.ts"), { code: "ENOENT" })
})

test("the AsyncLocalStorage tenant gate remains above the native atomic substrate", async () => {
  // Lot 7A.3 delimited the store into four layers behind workspaceStore.ts. The
  // gate did not move layer, so the claim is now read where each half lives:
  // the tenant context above, on the registry, and the locked atomic write
  // below, on the editor operations.
  const registry = await readFile("lib/codevalanche/workspace/workspaceStoreRegistry.ts", "utf8")
  const editor = await readFile("lib/codevalanche/workspace/workspaceStoreEditor.ts", "utf8")
  assert.match(registry, /AsyncLocalStorage/u)
  assert.match(editor, /withCodevalancheWorkspaceMutationLock/u)
  assert.match(editor, /writeFileAtomic/u)
})

test("the product atomic writer publishes exact text and binary bytes through the release host", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "codevalanche-atomic-product-route-"))
  t.after(async () => {
    await disposeAllKernelHosts()
    await rm(root, { recursive: true, force: true })
  })

  const textPath = path.join(root, "nested", "state.json")
  const binaryPath = path.join(root, "nested", "payload.bin")
  await writeFileAtomic(textPath, "{\"ready\":true}\n")
  await writeFileAtomic(binaryPath, new Uint8Array([0, 255, 17, 128, 10]))

  assert.equal(await readFile(textPath, "utf8"), "{\"ready\":true}\n")
  assert.deepEqual(await readFile(binaryPath), Buffer.from([0, 255, 17, 128, 10]))
})
