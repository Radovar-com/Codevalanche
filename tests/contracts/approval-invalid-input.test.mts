import assert from "node:assert/strict"
import test from "node:test"
import { parseCodevalancheDesktopNativeApprovalDecisionInput as parse } from "../../lib/desktop/codevalancheDesktopNativeApprovalBridge.ts"
import { operationContracts } from "../../lib/generated/contracts/agent-actions/index.ts"

test("the native bridge reports the approval owner's single invalid input error", () => {
  const { values, errors } = operationContracts["runs.approve"].policy
  assert.deepEqual(values.invalidInputErrors, ["native_approval_input_invalid"])
  const [code] = values.invalidInputErrors
  assert.equal(errors.filter(error => error === code).length, 1)
  const valid = { approvalId: "approval_1", scope: "network", grant: "auto" }
  const check = (expected: string) => {
    for (const input of [null, { ...valid, scope: "other" }, { ...valid, grant: "ask" }, { ...valid, approvalId: " a" }]) {
      const result = parse(input)
      assert.equal(result.ok, false)
      if (!result.ok) {
        const error: typeof code = result.error
        assert.equal(error, expected)
      }
    }
    assert.deepEqual(parse(valid), { ...valid, ok: true, decision: "allow_once" })
  }
  check(code)
  try {
    assert.ok(Reflect.set(values.invalidInputErrors, 0, "fixture_invalid_approval"))
    check("fixture_invalid_approval")
  } finally {
    assert.ok(Reflect.set(values.invalidInputErrors, 0, code))
  }
  check(code)
})
