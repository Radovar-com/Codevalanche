import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test, { mock } from "node:test"
import {
  listCodevalancheDesktopLocalAiBrowseInstalls,
  registerCodevalancheDesktopLocalAiBrowseInstall,
  resolveCodevalancheDesktopLocalAiBrowseInstallsPath,
  type CodevalancheDesktopLocalAiBrowseInstallSpec,
} from "../../lib/desktop/local-models/codevalancheDesktopLocalAiBrowseInstalls.ts"

// The fourth H-L14-05 instance originally had only code evidence. Exercise
// real register/list/storage; inject just the transient filesystem read error.
function spec(label: string): CodevalancheDesktopLocalAiBrowseInstallSpec {
  return {
    modelId: `creator-local:fixture.${label}:q4_k_m`, tag: `fixture.${label}:q4_k_m`, id: `hf-fixture-${label}`,
    repoId: `fixture/${label}`, file: "model.gguf", quant: "Q4_K_M", sha256: "a".repeat(64), sizeBytes: 1024,
    revision: "b".repeat(40), displayName: label, url: `https://huggingface.co/fixture/${label}/resolve/${"b".repeat(40)}/model.gguf`,
    architecture: null, contextLength: 8192, licenseId: null, emitsReasoningChannel: false, capabilities: [],
    registeredAt: "2026-10-02T03:00:00.000Z",
  }
}

function fixture(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "fix7-browse-read-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: root }
  const storePath = resolveCodevalancheDesktopLocalAiBrowseInstallsPath(env)
  registerCodevalancheDesktopLocalAiBrowseInstall(spec("first"), env)
  assert.equal(listCodevalancheDesktopLocalAiBrowseInstalls(env).length, 1)
  return { env, storePath }
}

test("CONTROL H-L14-05 browse installs: a successful read merges a second discovery intent", (t) => {
  const { env } = fixture(t)
  registerCodevalancheDesktopLocalAiBrowseInstall(spec("second"), env)
  assert.deepEqual(listCodevalancheDesktopLocalAiBrowseInstalls(env).map((row) => row.displayName), ["first", "second"])
})

for (const code of ["EBUSY", "EPERM", "EACCES"]) {
  test(`H-L14-05 browse installs: ${code} during stat must not erase existing discovery intents`, (t) => {
    const { env, storePath } = fixture(t)
    const before = fs.readFileSync(storePath, "utf8")
    const realStat = fs.statSync
    let injected = false
    mock.method(fs, "statSync", (...args: unknown[]) => {
      if (!injected && String(args[0]) === storePath) {
        injected = true
        throw Object.assign(new Error(`${code}: fixture read error`), { code })
      }
      return (realStat as (...args: unknown[]) => unknown)(...args)
    })
    try {
      try { registerCodevalancheDesktopLocalAiBrowseInstall(spec("second"), env) } catch { /* refusal is acceptable */ }
    } finally { mock.restoreAll() }
    assert.equal(injected, true, "control: actual register path reached filesystem read")
    assert.equal(fs.readFileSync(storePath, "utf8"), before, "uncertain read must refuse mutation and preserve all original bytes")
  })
}
