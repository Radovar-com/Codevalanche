import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import test from "node:test"

import {
  CodevalancheDesktopHostAccountAuthListAccountsResultSchema,
  CodevalancheDesktopHostAccountAuthStateCommandResultSchema,
  CodevalancheDesktopHostAccountAuthStateEventSchema,
} from "../../lib/desktop/host-contract/codevalancheDesktopHostAccountAuthSchemas.ts"

type CorpusCase = {
  id: string
  kind: "state_result" | "list_result" | "state_event"
  base?: string
  accepted: boolean
  patch?: Array<{ path: string[]; value?: unknown; remove?: true }>
}

const corpus = JSON.parse(await fs.readFile(
  path.join(import.meta.dirname, "../fixtures", "account-auth-contract-corpus.json"),
  "utf8",
)) as {
  version: number
  bases: Record<string, unknown>
  topLevelErrors: string[]
  stateErrorCodes: string[]
  listFailureReasons: string[]
  cases: CorpusCase[]
}

assert.equal(corpus.version, 1)

function materialize(base: unknown, patches: CorpusCase["patch"] = []): unknown {
  const value = structuredClone(base)
  for (const patch of patches) {
    let cursor = value as Record<string, unknown>
    for (const segment of patch.path.slice(0, -1)) cursor = cursor[segment] as Record<string, unknown>
    const key = patch.path.at(-1)!
    if (patch.remove) delete cursor[key]
    else cursor[key] = structuredClone(patch.value)
  }
  return value
}

function accepts(kind: CorpusCase["kind"], value: unknown): boolean {
  if (kind === "state_result") return CodevalancheDesktopHostAccountAuthStateCommandResultSchema.safeParse(value).success
  if (kind === "list_result") return CodevalancheDesktopHostAccountAuthListAccountsResultSchema.safeParse(value).success
  return CodevalancheDesktopHostAccountAuthStateEventSchema.safeParse(value).success
}

for (const row of corpus.cases) {
  test(`R8 account auth corpus: ${row.id}`, () => {
    const value = materialize(corpus.bases[row.base ?? row.kind], row.patch)
    assert.equal(accepts(row.kind, value), row.accepted, row.id)
  })
}

for (const code of corpus.topLevelErrors) {
  test(`R8 account auth accepts host refusal ${code}`, () => {
    const value = { ok: false, error: code }
    assert.equal(accepts("state_result", value), true, code)
    assert.equal(accepts("list_result", value), true, code)
  })
}

for (const code of corpus.stateErrorCodes) {
  test(`R8 account auth accepts produced state error ${code}`, () => {
    const value = materialize(corpus.bases.state_result, [
      { path: ["state", "phase"], value: "error" },
      { path: ["state", "mode"], value: "restore" },
      { path: ["state", "errorCode"], value: code },
    ])
    assert.equal(accepts("state_result", value), true, code)
  })
}

for (const reason of corpus.listFailureReasons) {
  test(`R8 account auth accepts produced list failure ${reason}`, () => {
    const value = materialize(corpus.bases.list_result, [{
      path: ["state"],
      value: { ok: false, reason, activeAccountRef: null, accounts: [] },
    }])
    assert.equal(accepts("list_result", value), true, reason)
  })
}
