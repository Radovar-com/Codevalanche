import "../_helpers/codevalancheTestSandboxIsolate.mts"

import assert from "node:assert/strict"
import fs from "node:fs"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import test, { mock } from "node:test"

import { writeJsonFileAtomicSync } from "../../lib/codevalanche/workspace/workspaceAtomicWriteSync.ts"

/**
 * H-L8-09 — disc plin (ENOSPC) la scrierea atomica: fisierul temporar ramane pe disc.
 *
 * `workspaceAtomicWriteSync.ts:8-14` deschide `<fisier>.tmp.<pid>.<rand>` cu "wx", apoi scrie si face fsync intr-un
 * `try/finally` care doar inchide descriptorul; stergerea temporarului (`:18-20`) acopera doar `rename`/`syncParentDirectory`.
 * La ENOSPC (sau orice eroare de scriere/fsync) fisierul vechi ramane intact (bine), dar un temporar nou ramane de fiecare data.
 * Snapshot-ul de recuperare a sesiunii se rescrie la fiecare 750 ms cat se tasteaza (`sessionAutosaveCoordinator.ts:29`),
 * de DOUA ori per salvare (`sessionSnapshotStore.ts:143,166`): pe un disc plin (discul C al ownerului e la ~95%, DEC-12) se aduna
 * ~2,7 fisiere `.tmp.*` pe secunda in directorul de recuperare, iar nimic nu le matura (REL-29: `*.tmp` ramase).
 *
 * Asteptat: la eroare de scriere nu ramane niciun `.tmp.*`. Obtinut: ramane unul per incercare.
 *
 * Comanda: node --experimental-strip-types --experimental-specifier-resolution=node --experimental-test-module-mocks \
 *   --test --test-concurrency=1 tests/hunt/L8/H-L8-09.test.mts
 */

function enospc(): never {
  throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC", syscall: "write" })
}

test("control: o scriere reusita nu lasa fisiere temporare", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "l8-enospc-control-"))
  try {
    writeJsonFileAtomicSync(path.join(dir, "state.json"), { ok: true })
    assert.deepEqual(readdirSync(dir), ["state.json"])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

for (const failing of ["writeFileSync", "fsyncSync"] as const) {
  test(`H-L8-09: o eroare ENOSPC la \`${failing}\` nu trebuie sa lase un fisier .tmp.* si nici sa strice fisierul vechi`, () => {
    const dir = mkdtempSync(path.join(tmpdir(), "l8-enospc-"))
    const target = path.join(dir, "recovery-current.json")
    try {
      writeFileSync(target, JSON.stringify({ version: "old" }))
      mock.method(fs, failing, enospc)
      let failure: unknown = null
      try { writeJsonFileAtomicSync(target, { version: "new" }) } catch (error) { failure = error }
      mock.restoreAll()
      assert.equal((failure as NodeJS.ErrnoException | null)?.code, "ENOSPC", "eroarea trebuie propagata")
      assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { version: "old" }, "fisierul vechi trebuie sa ramana intact")
      const litter = readdirSync(dir).filter((name) => name !== "recovery-current.json")
      assert.deepEqual(litter, [], `fisiere ramase dupa o scriere esuata: ${JSON.stringify(litter)}`)
    } finally {
      mock.restoreAll()
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
