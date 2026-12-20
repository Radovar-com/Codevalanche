import { readFileSync } from "node:fs"
import { readFile } from "node:fs/promises"

export class CodevalancheDesktopSecretAuthorityError extends Error {
  readonly code = "codevalanche_desktop_secret_authority_stale"

  constructor() {
    super("Codevalanche credential authority is stale or revoked; remote model invocation was blocked.")
    this.name = "CodevalancheDesktopSecretAuthorityError"
  }
}

/**
 * A packaged Desktop sidecar receives an epoch and the path of the current
 * authority record. Rotating the record revokes the old process even when OS
 * process termination is delayed or fails. Web/legacy runtimes declare
 * neither value and keep their historical provider behavior.
 */
export function isCodevalancheDesktopSecretAuthorityCurrent(
  env: Record<string, string | undefined>,
  readAuthorityText: (filePath: string) => string = (filePath) => readFileSync(/*turbopackIgnore: true*/ filePath, "utf8"),
): boolean {
  const authorityPath = env.CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_PATH?.trim()
  const expectedEpoch = env.CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_EPOCH?.trim()
  if (!authorityPath && !expectedEpoch) return true
  if (!authorityPath || !expectedEpoch) return false
  try {
    const parsed = JSON.parse(readAuthorityText(authorityPath)) as {
      version?: unknown
      epoch?: unknown
    }
    return parsed.version === 1 && parsed.epoch === expectedEpoch
  } catch {
    return false
  }
}

export function assertCodevalancheDesktopSecretAuthorityCurrent(
  env: Record<string, string | undefined>,
  readAuthorityText?: (filePath: string) => string,
): void {
  if (!isCodevalancheDesktopSecretAuthorityCurrent(env, readAuthorityText)) {
    throw new CodevalancheDesktopSecretAuthorityError()
  }
}

/** Monitoring uses asynchronous IO; admission/publication keep their immediate check. */
export async function isCodevalancheDesktopSecretAuthorityCurrentAsync(env: Record<string, string | undefined>): Promise<boolean> {
  const authorityPath = env.CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_PATH?.trim()
  if (!authorityPath) return isCodevalancheDesktopSecretAuthorityCurrent(env, () => "")
  try {
    const text = await readFile(/*turbopackIgnore: true*/ authorityPath, "utf8")
    return isCodevalancheDesktopSecretAuthorityCurrent(env, () => text)
  } catch { return false }
}
