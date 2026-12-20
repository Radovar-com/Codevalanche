// Audit 3 Dec 2026, Z10: each static Studio build moved its previous outputs
// into a new `.creator/static-studio-archive/previous-*` folder, never removed.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { pruneStaticStudioArchive, STATIC_STUDIO_ARCHIVE_KEEP } from '../../scripts/astra129/build-static-studio.mjs'

test('the archive keeps only the newest generated folders and leaves anything else alone', async () => {
  const archive = await mkdtemp(path.join(os.tmpdir(), 'cv-static-archive-'))
  try {
    const total = STATIC_STUDIO_ARCHIVE_KEEP + 5
    for (let index = 0; index < total; index += 1) {
      const folder = await mkdtemp(path.join(archive, 'previous-'))
      await writeFile(path.join(folder, 'index.html'), String(index))
      const at = new Date(Date.UTC(2026, 11, 3, 0, index))
      await utimes(folder, at, at)
    }
    await mkdir(path.join(archive, 'kept-by-hand'))
    await writeFile(path.join(archive, 'previous-notes.txt'), 'not a generated folder')

    const removed = await pruneStaticStudioArchive(archive)
    assert.equal(removed.length, 5)
    const left = await readdir(archive)
    assert.equal(left.filter(name => /^previous-[A-Za-z0-9]{6}$/u.test(name)).length, STATIC_STUDIO_ARCHIVE_KEEP)
    assert.ok(left.includes('kept-by-hand') && left.includes('previous-notes.txt'), 'only owned folders are pruned')
    // Again: nothing more to remove.
    assert.deepEqual(await pruneStaticStudioArchive(archive), [])
    // A missing archive is not an error.
    assert.deepEqual(await pruneStaticStudioArchive(path.join(archive, 'absent')), [])
  } finally {
    await rm(archive, { recursive: true, force: true })
  }
})
