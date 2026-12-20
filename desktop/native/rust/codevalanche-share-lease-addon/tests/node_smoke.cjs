const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');

// Run with the built .node module as the first argument.
test('native addon keeps its unsupported-platform refusals', {
  skip: process.platform === 'win32',
}, () => {
  const addon = require(path.resolve(process.argv[2]));
  assert.throws(() => addon.acquireExistingShareLease('', '', ''),
    { message: 'share_lease_unsupported' });
  assert.throws(() => addon.processBirth(0),
    { message: 'share_lease_unsupported' });
  assert.throws(() => addon.syncExistingDirectory('', ''),
    { message: 'directory_sync_unsupported' });
});
