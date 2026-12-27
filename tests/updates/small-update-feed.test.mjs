import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { signCodevalancheDesktopUpdateFeedDocument } from '../../scripts/sign-codevalanche-desktop-update-feed.mjs'
import { verifyCodevalancheDesktopUpdateFeedSignature } from '../../lib/desktop/updates/codevalancheDesktopUpdateFeedSignature.ts'
import { prepareSmallUpdateFeed } from '../../scripts/prepare-small-update-parts.mjs'

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'small-feed-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = path.join(root, 'Setup.exe')
  const bytes = Buffer.alloc(8 * 1024 ** 2 + 919, 31)
  bytes.fill(77, bytes.length - 919)
  await writeFile(file, bytes)
  const installer = Object.freeze({
    url: 'https://updates.example/Setup.exe', fileName: 'Setup.exe',
    sizeBytes: bytes.length, sha512: createHash('sha512').update(bytes).digest('base64'),
  })
  const feed = Object.freeze({
    version: '1.2.0', commit: 'a'.repeat(40), channel: 'stable', autoUpdateReady: true, installer,
  })
  return { file, feed, bytes }
}

test('the existing signer covers every range across the read buffer boundary', async t => {
  const { file, feed, bytes } = await fixture(t)
  const proposal = await prepareSmallUpdateFeed(feed, file)
  assert.deepEqual(proposal.installer, feed.installer)
  assert.equal(feed.installerFiles, undefined)
  let offset = 0
  for (const [size, hash] of proposal.installerFiles.parts) {
    assert.equal(hash, createHash('sha256').update(bytes.subarray(offset, offset + size)).digest('base64'))
    offset += size
  }
  assert.equal(offset, bytes.length)
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const trustedPublicKeyPems = [publicKey.export({ type: 'spki', format: 'pem' })]
  const signed = signCodevalancheDesktopUpdateFeedDocument({
    feed: proposal, trustedPublicKeyPems, privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  })
  const verify = () => verifyCodevalancheDesktopUpdateFeedSignature(signed, trustedPublicKeyPems)
  assert.equal(verify().ok, true)
  assert.equal(verifyCodevalancheDesktopUpdateFeedSignature(signed).ok, false)
  signed.installerFiles.parts.at(-1)[0] += 1
  assert.equal(verify().ok, false)
})

test('no change to signed, mismatched or oversized offers', async t => {
  const { file, feed } = await fixture(t)
  const attach = changes => prepareSmallUpdateFeed({ ...feed, ...changes }, file)
  await assert.rejects(attach({ feedSignature: {} }), /already_signed/u)
  await assert.rejects(attach({ installer: { ...feed.installer, sizeBytes: 1 } }), /mismatch/u)
  await assert.rejects(attach({ installer: { ...feed.installer, sha512: 'wrong' } }), /mismatch/u)
  await assert.rejects(attach({ notes: 'x'.repeat(262144) }), /too_large/u)
})
