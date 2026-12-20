import type { CodevalancheDesktopUpdateState } from '../codevalancheDesktopUpdateUiContract.ts'

// Observation metadata stays out of the DTO and never changes its presentation.
const confirmed = new WeakMap<CodevalancheDesktopUpdateState, boolean>()
export function markUpdateObservation(state: CodevalancheDesktopUpdateState, valid: boolean) {
  confirmed.set(state, valid)
  return state
}
export function mayCacheUpdateObservation(state: CodevalancheDesktopUpdateState): boolean {
  return (confirmed.get(state) ?? Boolean(state.currentVersion))
    && !['checking', 'downloading', 'verifying'].includes(state.status)
}
