/**
 * Audit 23 Nov 2026 (1.1.73.10): About showed no version history (HTTP 422).
 * Test builds are written `## v1.1.71.3`; the heading read only three numbers,
 * so 1.1.71.3 collided with 1.1.71 and the whole list was refused. The native
 * reader has the same rule (desktop_release_history.rs, its own unit test).
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { resolveCodevalancheDesktopWhatsNewPresentation } from '../../lib/desktop/codevalancheDesktopWhatsNew.ts'
import { CODEVALANCHE_DESKTOP_WHATS_NEW_NOTES as notes } from '../../lib/desktop/codevalancheDesktopWhatsNewNotes.ts'
import { compareCodevalancheDesktopReleaseVersions, parseCodevalancheDesktopReleaseHistory } from '../../lib/desktop/updates/codevalancheDesktopReleaseHistory.ts'
import { compareCodevalancheDesktopVersions } from '../../lib/desktop/updates/codevalancheDesktopUpdateStatus.ts'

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

test('a version declared with a plus is the same test build, between its release and the next one', () => {
  assert.equal(compareCodevalancheDesktopReleaseVersions('1.1.90+4', '1.1.90.4'), 0)
  for (const [older, newer] of [['1.1.90', '1.1.90+2'], ['1.1.90+2', '1.1.90+4'], ['1.1.90+4', '1.1.90+10'], ['1.1.90+4', '1.1.91'], ['1.1.62', '1.1.90+4']]) {
    assert.ok(compareCodevalancheDesktopReleaseVersions(newer!, older!) > 0, `${older} -> ${newer}`)
    assert.ok(compareCodevalancheDesktopReleaseVersions(older!, newer!) < 0, `${newer} -> ${older}`)
  }
})

test("What's new appears once after an update from one test build to the next, with that build's notes", () => {
  const entries = parseCodevalancheDesktopReleaseHistory([
    '## v1.1.90.4 — 2026-12-23', '### Bug Fixes', '- four', '',
    '## v1.1.90.2 — 2026-12-23', '- two', '',
    '## v1.1.90 — 2026-12-22', '- release', '',
  ].join('\n'))
  // 1.1.90.2 itself remembered only 1.1.90.
  for (const lastSeenVersion of ['1.1.90+2', '1.1.90.2', '1.1.90']) {
    const state = resolveCodevalancheDesktopWhatsNewPresentation({ entries, currentVersion: '1.1.90.4', lastSeenVersion, notes })
    assert.equal(state.kind, 'show', lastSeenVersion)
    if (state.kind !== 'show') continue
    assert.equal(state.currentEntry.version, '1.1.90.4')
    assert.deepEqual(resolveCodevalancheDesktopWhatsNewPresentation({ entries, currentVersion: '1.1.90.4', lastSeenVersion: state.nextLastSeenVersion, notes }), { kind: 'noop' })
  }
  const gate = readFileSync(new URL('../../app/studio/settings/_components/CodevalancheDesktopWhatsNewGate.tsx', import.meta.url), 'utf8')
  assert.match(gate, /const currentVersion = body\.displayVersion \|\| body\.currentVersion/u, 'the window asks for the test build, not for its release')
})

test('the updater offers the next release to a test build, and never its own release', () => {
  assert.equal(compareCodevalancheDesktopVersions('1.1.90-stable-0123456789ab+4', '1.1.91-stable-ba9876543210'), 1)
  assert.equal(compareCodevalancheDesktopVersions('1.1.90-stable-0123456789ab+4', '1.1.90-stable-ba9876543210'), 0)
})
