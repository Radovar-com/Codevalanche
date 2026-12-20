// Exercise the real renderer lifecycle with a controlled clock and no network.
// The UI state is "up-to-date". The audit file uses a different spelling.
import assert from 'node:assert/strict'
import { createCodevalancheDesktopAppUpdateLifecycle } from '../../lib/desktop/updates/codevalancheDesktopAppUpdateLifecycle.ts'

for (const enabled of [false, true]) {
  for (const automaticDownload of [false, true]) {
    const state = {
      status: 'up-to-date', currentVersion: '1.1.85', latestVersion: '1.1.85',
      bytesDownloaded: 0, totalBytes: null, resumed: false, failureCode: '',
      enabled, fromVersion: '1.1.85', rolloutStage: 'general',
    }
    const log = []
    let at = 0
    const lifecycle = createCodevalancheDesktopAppUpdateLifecycle({
      readSettings: async () => ({ ok: true, automaticDownload }),
      readState: async () => state,
      sendCommand: async action => {
        log.push({ at, action })
        return { ok: true, state }
      },
      now: () => at,
    })
    for (; at < 7_200_000; at += 2_000) await lifecycle.tick()
    assert.deepEqual(log, enabled
      ? [0, 1_800_000, 3_600_000, 5_400_000].map(at => ({ at, action: 'check' }))
      : [])
    console.log(JSON.stringify({ enabled, automaticDownload, log }))
  }
}
