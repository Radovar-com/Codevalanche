/**
 * Audit 23 Nov 2026 (1.1.73.10): About showed no version history (HTTP 422).
 * Test builds are written `## v1.1.71.3`; the heading read only three numbers,
 * so 1.1.71.3 collided with 1.1.71 and the whole list was refused. The native
 * reader has the same rule (desktop_release_history.rs, its own unit test).
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { compareCodevalancheDesktopReleaseVersions, parseCodevalancheDesktopReleaseHistory } from '../../lib/desktop/updates/codevalancheDesktopReleaseHistory.ts'

test('a test build with four numbers is its own version, after its release', () => {
  const entries = parseCodevalancheDesktopReleaseHistory([
    '## v1.1.71.3 — 2026-11-19', '### Bug Fixes', '- three', '',
    '## v1.1.71.10 — 2026-11-20', '- ten', '',
    '## v1.1.71 — 2026-11-18', '- release', '',
    '## v1.1.70 — 2026-11-17', '- older', '',
  ].join('\n'))
  assert.deepEqual(entries.map(entry => entry.version), ['1.1.71.10', '1.1.71.3', '1.1.71', '1.1.70'])
  assert.ok(compareCodevalancheDesktopReleaseVersions('1.1.72', '1.1.71.10') > 0)
})

test('the changelog that ships reads in full', () => {
  const changelog = readFileSync(new URL('../../CHANGELOG.md', import.meta.url), 'utf8')
  const headings = changelog.split(/\r?\n/u).filter(line => /^##\s+\[?v?\d+\.\d+\.\d+/u.test(line))
  assert.ok(headings.some(line => /^##\s+\[?v?\d+\.\d+\.\d+\.\d+/u.test(line)), 'the shipped changelog carries test builds')
  assert.ok(parseCodevalancheDesktopReleaseHistory(changelog).length > 0)
})
