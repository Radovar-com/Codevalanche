import test from 'node:test'
import assert from 'node:assert/strict'
import * as contracts from '../../lib/desktop/conversation-import/conversationImportTypes.ts'

test('internal import limits and ID prefixes do not remain unused public exports', () => {
  assert.equal(Object.hasOwn(contracts, 'CONVERSATION_IMPORT_DEFAULT_MAX_SESSION_FILE_BYTES'), false)
  assert.equal(Object.hasOwn(contracts, 'CONVERSATION_IMPORT_MESSAGE_ID_PREFIX'), false)
})
