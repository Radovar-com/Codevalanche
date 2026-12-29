import type { WebDisplayOptions } from '../../lib/generated/contracts/web-display-options.ts'

/** What the sign-in page may offer. An answer that cannot be read offers nothing; one unreadable name hides only itself. */
export function readWebDisplayOptions(value: unknown): WebDisplayOptions {
  const answer: Partial<Record<keyof WebDisplayOptions, unknown>> = value && typeof value === 'object' ? value : {}
  const brokers: readonly unknown[] = Array.isArray(answer.enabledBrokers) ? answer.enabledBrokers : []
  return { signup: answer.signup === true, enabledBrokers: brokers.filter(name => typeof name === 'string') }
}
