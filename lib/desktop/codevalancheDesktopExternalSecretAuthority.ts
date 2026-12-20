import {
  assertCodevalancheDesktopSecretAuthorityCurrent,
  CodevalancheDesktopSecretAuthorityError,
} from "../ai/codevalancheDesktopSecretAuthority.ts"

export type CodevalancheDesktopExternalSecretAuthorityFailure = {
  readonly ok: false
  readonly error: {
    readonly code: "codevalanche_desktop_secret_authority_stale"
    readonly message: string
  }
}

/**
 * Remote external providers can retain API keys or account-backed sessions in
 * a long-lived sidecar. Re-check the epoch at each dispatch so a rotated
 * authority revokes that exact process before it can spawn or reach a network.
 */
export function enforceCodevalancheDesktopExternalSecretAuthority(
  env: Record<string, string | undefined>,
  readAuthorityText?: (filePath: string) => string,
): CodevalancheDesktopExternalSecretAuthorityFailure | null {
  try {
    assertCodevalancheDesktopSecretAuthorityCurrent(env, readAuthorityText)
    return null
  } catch (error) {
    const message = error instanceof CodevalancheDesktopSecretAuthorityError
      ? error.message
      : "Codevalanche credential authority could not be verified; external execution was blocked."
    return {
      ok: false,
      error: { code: "codevalanche_desktop_secret_authority_stale", message },
    }
  }
}
