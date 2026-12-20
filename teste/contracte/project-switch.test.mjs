import assert from 'node:assert/strict'
import test from 'node:test'
import { createSwitchDeadline, assertProjectIdentity } from '../specs/helpers/project-switch.ts'

test('the same five-second budget covers every switch action; zero cannot become an unlimited timeout', () => {
  let now = 100
  const deadline = createSwitchDeadline(() => now)
  now = 1100; assert.equal(deadline.remaining(), 4000)
  now = 4100; assert.equal(deadline.remaining(), 1000)
  now = 5099; assert.equal(deadline.remaining(), 1)
  now = 5100; assert.throws(() => deadline.remaining(), /5 secunde/u)
})

test('project identity requires URL, sidebar, visible marker and its source together', () => {
  const target = { id: 'beta-id', key: 'beta', name: 'Playlist Beta', markerPath: 'playlist-beta.txt' }
  const good = { workspaceId: 'beta-id', sidebarWorkspaceId: 'beta-id', targetVisible: true, otherVisible: false, filePath: 'playlist-beta.txt', workspaceLabel: 'Playlist Beta playlist-beta.txt', source: 'PLAYLIST_BETA\n' }
  assert.doesNotThrow(() => assertProjectIdentity(good, target))
  for (const changed of [
    { workspaceId: 'alfa-id' }, { sidebarWorkspaceId: 'alfa-id' }, { targetVisible: false },
    { otherVisible: true }, { filePath: 'playlist-alfa.txt' }, { workspaceLabel: 'Playlist Alfa' }, { source: 'PLAYLIST_ALFA' },
  ]) assert.throws(() => assertProjectIdentity({ ...good, ...changed }, target), /identitatea/u)
})

test('a transient Files disappearance records route and pane checks without content or IDs', () => {
  const target = { id: 'beta-id', key: 'beta', name: 'Playlist Beta', markerPath: 'playlist-beta.txt' }
  const missing = {
    workspaceId: target.id, sidebarWorkspaceId: target.id, targetVisible: false, otherVisible: false,
    filePath: '', workspaceLabel: '', source: 'fixture-private-buffer',
    render: { filesBodyPresent: false, filesOpen: true, routeFileMatches: true, routeCodeTab: true },
  }
  assert.throws(() => assertProjectIdentity(missing, target), (error) => {
    assert.match(error.message, /"targetMarker":false/u)
    assert.match(error.message, /"filesBodyPresent":false/u)
    assert.match(error.message, /"routeFileMatches":true/u)
    assert.doesNotMatch(error.message, /fixture-private-buffer|beta-id|playlist-beta\.txt/u)
    return true
  })
})
