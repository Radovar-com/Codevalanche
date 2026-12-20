import {
  bindCodevalancheConnectionRunEnvironment,
  isCodevalancheConnectionRunEnvironmentCurrent,
  readCodevalancheConnectionRunCredential,
} from "../../desktop/codevalancheConnectionsRunCredentials.ts"

// Targets already carry the private upload credential; keep their revocation
// proof outside the object so it cannot become a route DTO or a receipt field.
const environments = new WeakMap<object, object>()

export function resolveCodevalancheVoiceProviderCredential(providerId: "groq" | "openai", env: NodeJS.ProcessEnv) {
  try {
    const bound = bindCodevalancheConnectionRunEnvironment({ providerId, env })
    const key = (providerId === "groq" ? bound.env.GROQ_API_KEY : bound.env.OPENAI_API_KEY)?.trim()
    return key ? { key, environment: bound.env } : null
  } catch (error) {
    if (error instanceof Error && /^connection_/u.test(error.message)) return null
    throw error
  }
}

export function bindCodevalancheVoiceCredentialTarget<T extends object>(target: T, environment: object): T {
  environments.set(target, environment)
  return target
}

export function assertCodevalancheVoiceCredentialTargetCurrent(target: object): void {
  const environment = environments.get(target)
  if (environment && !isCodevalancheConnectionRunEnvironmentCurrent(environment)) throw new Error("connection_run_lease_stale")
}

/** Availability uses the same migrated default as transcription, never stale env. */
export function hasCodevalancheVoiceProviderCredential(providerId: "groq" | "openai", env: NodeJS.ProcessEnv): boolean {
  try { return Boolean(readCodevalancheConnectionRunCredential(providerId, env)) }
  catch (error) {
    if (error instanceof Error && /^connection_/u.test(error.message)) return false
    throw error
  }
}
