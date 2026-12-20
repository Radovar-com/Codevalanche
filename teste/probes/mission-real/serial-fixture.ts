import type { Harness } from '../../lib/user-journeys.ts'

export const realHarness = (): Harness | null => {
  const value = process.env.PLAYLIST_T409_REAL_HARNESS
  return value === 'codex' || value === 'claude-code' ? value : null
}

export function realT409Ready() {
  return process.platform === 'win32' && process.env.PLAYLIST_T409_REAL_READY === '1'
    && process.env.PLAYLIST_CODE === 'T409' && process.env.PLAYLIST_SET === 'Misiuni'
    && !process.env.PLAYLIST_LANE && realHarness() !== null
}
