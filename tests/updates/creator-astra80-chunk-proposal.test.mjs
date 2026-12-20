import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, readdir, rm, truncate } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import test from 'node:test'

test('chunk proposal is explicitly opt-in, unsigned, bounded and byte-exact', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'astra80-proposal-'))
  const run = args => spawnSync(process.execPath, ['scripts/prepare-codevalanche-installer-files.mjs', ...args], { encoding: 'utf8' })
  try {
    const bytes = Buffer.concat([Buffer.alloc(1024 ** 2, 7), Buffer.from('tail')])
    const installer = path.join(root, 'Setup.exe'), out = path.join(root, 'proposal')
    await writeFile(installer, bytes)
    assert.notEqual(run([installer, out]).status, 0)
    assert.deepEqual((await readdir(root)).sort(), ['Setup.exe'])
    const result = run(['--prototype', installer, out])
    assert.equal(result.status, 0, result.stderr)
    const proposal = JSON.parse(await readFile(path.join(out, 'installer-files-unsigned.json'), 'utf8'))
    assert.equal(proposal.feedSignature, undefined)
    assert.equal(proposal.installerFiles.files.length, 2)
    assert.equal(proposal.installerFiles.files[1].sizeBytes, 4)
    const parts = []
    for (const file of proposal.installerFiles.files) {
      const content = await readFile(path.join(out, 'chunks', file.sha256))
      assert.equal(createHash('sha256').update(content).digest('hex'), file.sha256)
      parts.push(content)
    }
    assert.deepEqual(Buffer.concat(parts), bytes)
    assert.equal(proposal.sha512, createHash('sha512').update(bytes).digest('base64'))
    assert.equal(JSON.stringify(proposal).includes(root), false)
    assert.notEqual(run(['--prototype', installer, out]).status, 0)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('large installers use a compact manifest within the existing feed size limit', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'astra80-large-'))
  try {
    const installer = path.join(root, 'large.exe'), out = path.join(root, 'proposal')
    await writeFile(installer, '')
    await truncate(installer, 1024 ** 3 + 1)
    const result = spawnSync(process.execPath, ['scripts/prepare-codevalanche-installer-files.mjs', '--prototype', installer, out], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    const text = await readFile(path.join(out, 'installer-files-unsigned.json'), 'utf8')
    const proposal = JSON.parse(text)
    assert.equal(proposal.installerFiles.chunkSize, 2 * 1024 ** 2)
    assert.equal(proposal.installerFiles.files.length, 513)
    assert.ok(Buffer.byteLength(JSON.stringify(proposal.installerFiles)) < 128 * 1024)
  } finally { await rm(root, { recursive: true, force: true }) }
})
