import { getCodevalancheSessionSnapshot } from '../../codevalanche/session/codevalancheSessionStore.ts'
import { getStateNotificationClient, type StateSource } from './stateNotificationClient.ts'

export function notificationSessionScope(): string | null {
  const current = getCodevalancheSessionSnapshot()
  if (!current.authorized || !current.session) return null
  return JSON.stringify([current.sessionGeneration, current.session.tenantId, current.session.userId])
}

/** Cache only confirmed observations in the current renderer identity. */
export function readNotificationState<T>(source: StateSource, load: () => Promise<T>, options: {
  client?: ReturnType<typeof getStateNotificationClient>
  scope?: () => string | null
  accept?: (value: T) => boolean
} = {}): Promise<T> {
  const scope = (options.scope ?? notificationSessionScope)()
  if (scope === null) return load()
  return (options.client ?? getStateNotificationClient()).read(source, scope, load, options.accept)
}

/** A confirmed missing file is a durable observation, not a transport failure.
 * Keep the original error/read-only result; file creation invalidates it natively.
 * Successful consent reads stay fresh at the original business decision points.
 */
export function readNotificationSettings<T extends { ok: boolean; loadState?: string | null; error?: string | null }>(load: () => Promise<T>, options: {
  client?: ReturnType<typeof getStateNotificationClient>
  scope?: () => string | null
} = {}): Promise<T> {
  return readNotificationState('settings', load, { ...options,
    accept: value => !value.ok && value.loadState === 'missing_file' && value.error === 'settings_file_missing',
  })
}
