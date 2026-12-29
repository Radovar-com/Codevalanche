import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { fetchCodevalancheDesktopUpdateCandidate } from '../../lib/desktop/updates/codevalancheDesktopUpdateFeedSource.ts'
import { signTestFeed, TEST_FEED_TRUSTED_KEYS } from '../_helpers/codevalancheDesktopUpdateFeedSigningFixture.mts'

// Rebuilding the installer is proven in Rust: desktop/domains/updates/tests.
const size = 65536
const parts = [Buffer.alloc(size, 1), Buffer.alloc(size, 3)]
const target = Buffer.concat(parts)
const body = { version: '1.0.2', commit: 'a'.repeat(40), channel: 'stable',
  installer: { url: 'https://updates.example.test/Setup.exe', fileName: 'Setup.exe', sizeBytes: target.length,
    sha512: createHash('sha512').update(target).digest('base64') },
  installerFiles: { schema: 'codevalanche.installer-files@1', chunkSize: size,
    files: parts.map(b => ({ sha256: createHash('sha256').update(b).digest('hex'), sizeBytes: b.length })) } }

test('signed optional manifest survives feed selection while the existing feed parser remains compatible', async () => {
  const selected = await fetchCodevalancheDesktopUpdateCandidate({
    feedUrl: 'https://updates.example.test/feed.json', currentVersion: '1.0.1', expectedChannel: 'stable', signerPins: null,
    trustedFeedKeys: TEST_FEED_TRUSTED_KEYS,
    feedFetch: async () => Response.json(signTestFeed({ ...body, appName: 'Codevalanche',
      autoUpdateReady: true, generatedAt: '2026-10-26T00:00:00Z', updateSource: 'public-github-releases',
      releasesUrl: 'https://updates.example.test/releases' })),
  })
  assert.ok(selected)
  assert.ok('installerFilesFeed' in selected)
})
