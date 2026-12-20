import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { test } from "node:test"

const script = join(import.meta.dirname, "../../scripts/codevalanche-recovery-diagnostic.mjs")
const secret = "C:\\private\\owner-name\\db.sqlite"

function diagnose(operation: string, exit: number, receipt: unknown, status: number, expected: object) {
  const result = spawnSync(process.execPath, ["--v8-pool-size=1", script, operation, String(exit)], {
    input: typeof receipt === "string" ? receipt : JSON.stringify(receipt),
    encoding: "utf8", windowsHide: true, timeout: 10000,
  })
  assert.ifError(result.error)
  assert.equal(result.stderr, "")
  assert.equal(result.status, status)
  assert.equal(result.stdout.includes("owner-name"), false)
  assert.deepEqual(JSON.parse(result.stdout), expected)
}

test("list, restore and profile transfer produce distinct path-free evidence", () => {
  diagnose("list", 0, { ok:true, copies:[secret] }, 0, { operation:"list", status:"ok", copies:1 })
  diagnose("restore", 0, { ok:true, report:{ restored_from:secret, replaced:[secret+".old"] } },
    0, { operation:"restore", status:"ok", replaced:1 })
  diagnose("profile", 0, { format:1, ok:true }, 0, { operation:"profile", status:"ok", format:1 })
})

test("refusal is separate from corruption and never echoes private details", () => {
  diagnose("restore", 3, { ok:false, code:"store.error.already_open", detail:secret },
    3, { operation:"restore", status:"refused", reason:"already_open" })
  diagnose("restore", 2, { ok:false, code:"store.error.owner_name", detail:secret },
    2, { operation:"restore", status:"refused", reason:"other" })
  diagnose("profile", 1, { format:1, ok:false }, 1, { operation:"profile", status:"refused", format:1 })
})

test("wrong helper, wrong exit, repeated keys or broken output cannot certify recovery", () => {
  const invalid = { status:"invalid" }
  diagnose("restore", 0, { ok:true, copies:[] }, 65, invalid)
  diagnose("profile", 1, { format:1, ok:true }, 65, invalid)
  diagnose("restore", 0, { ok:false, code:"store.error.io", detail:secret }, 65, invalid)
  diagnose("restore", 2, { ok:false, code:"store.error.already_open", detail:secret }, 65, invalid)
  diagnose("profile", 0, { ok:true, format:1, path:secret }, 65, invalid)
  diagnose("profile", 0, '{"ok":false,"\\u006fk":true,"format":1}', 65, invalid)
  diagnose("profile", 0, '{"ok":true,"format":1}\n{}', 65, invalid)
  diagnose("restore", 0, secret, 65, invalid)
})
