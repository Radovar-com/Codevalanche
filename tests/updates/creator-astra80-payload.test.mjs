import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

const api = await import('../../scripts/measure-codevalanche-update-payload.mjs').catch(() => ({}))

test('payload comparison counts changed, added, removed and unchanged bytes by component', async () => {
  assert.equal(typeof api.inventoryPayload, 'function')
  const root = await mkdtemp(path.join(tmpdir(), 'astra80-measure-'))
  try {
    for (const side of ['a', 'b']) {
      await mkdir(path.join(root, side, 'resources/runtime/node'), { recursive: true })
      await mkdir(path.join(root, side, 'resources/app'), { recursive: true })
      await writeFile(path.join(root, side, 'resources/runtime/node/node'), 'fixed-runtime')
    }
    await writeFile(path.join(root, 'a/resources/app/change'), 'old')
    await writeFile(path.join(root, 'b/resources/app/change'), 'new!')
    await writeFile(path.join(root, 'a/resources/app/removed'), 'gone')
    await writeFile(path.join(root, 'b/resources/app/added'), 'add')
    const before = await api.inventoryPayload(path.join(root, 'a'))
    const after = await api.inventoryPayload(path.join(root, 'b'))
    const diff = api.comparePayloads(before, after)
    assert.deepEqual(diff.total, { beforeBytes: 20, afterBytes: 20, unchangedFiles: 1,
      unchangedBytes: 13, changedFiles: 1, addedFiles: 1, removedFiles: 1, downloadBytes: 7 })
    assert.equal(diff.components['runtime/node'].downloadBytes, 0)
    assert.equal(diff.components.app.downloadBytes, 7)
    assert.equal(JSON.stringify(before).includes(root), false)
    await symlink(path.join(root, 'a'), path.join(root, 'b/escape'))
    await assert.rejects(api.inventoryPayload(path.join(root, 'b')), /link/)
  } finally { await rm(root, { recursive: true, force: true }) }
})
