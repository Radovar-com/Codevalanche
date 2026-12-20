import assert from 'node:assert/strict'
import test from 'node:test'
import * as full from '../../lib/ai/codevalancheNativePermission.ts'
import * as contract from '../../lib/ai/codevalancheNativePermissionContract.ts'

// The queue schema (a type-only base module) reads the harness-default id and the Gemini id shape from the
// contract file; the product module keeps its own copy because its mounted test bundles list its imports.
// Both copies must stay identical.
test('the native permission contract file and the product module agree on the default id and the Gemini id shape', () => {
  assert.equal(contract.CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID, full.CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID)
  for (const value of [contract.CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID, 'default', 'auto_edit', 'yolo', 'a'.repeat(64), 'a'.repeat(65), '', '-flag', '--approval-mode', 'x y', 'ok-1_2', 0, null, undefined, {}]) {
    // The product module's own check is private: read it through the normalizer for a Gemini CLI permission.
    const accepted = full.normalizeCodevalancheNativePermission({ contractId: 'gemini-cli', value, native: { approvalMode: value } }, 'gemini-cli') !== null
    assert.equal(accepted, contract.isCodevalancheGeminiApprovalModeId(value) || value === contract.CODEVALANCHE_NATIVE_PERMISSION_HARNESS_DEFAULT_ID, String(value))
  }
})
