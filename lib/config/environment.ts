import { z } from 'zod'
import { CodevalancheConfigError } from './configErrors.ts'
import { environmentKeys } from './environmentKeys.ts'

type EnvironmentKey = typeof environmentKeys[number]
export type Environment = NodeJS.ProcessEnv & Partial<Record<EnvironmentKey, string>>

// Consumers retain their existing parsing and contextual defaults.
const valueSchema = z.string().optional()
export const environmentSchema = z.object(Object.fromEntries(
  environmentKeys.map(key => [key, valueSchema]),
)).catchall(valueSchema)

/** Validate without cloning, filling defaults, dropping OS keys or exposing values. */
export function validateEnvironment<T extends Environment>(source: T): T {
  const result = environmentSchema.safeParse(source)
  if (!result.success) {
    const keys = [...new Set(result.error.issues.map(issue => String(issue.path[0] ?? 'environment')))]
    throw new CodevalancheConfigError("invalid_environment_keys", `Invalid environment keys: ${keys.join(', ')}; use text values or remove the keys.`)
  }
  return source
}

let validated: Environment | undefined = validateEnvironment(process.env)

/** Read on each call: secret reloads and dev probes replace or mutate the live object. */
export function getEnvironment(): Environment {
  const source = process.env
  if (source !== validated) validated = validateEnvironment(source)
  return source
}
