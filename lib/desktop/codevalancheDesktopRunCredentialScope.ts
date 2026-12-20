import { createHash } from "node:crypto"

export type CodevalancheDesktopRunCredentialScope =
  | { readonly kind: "none" }
  | {
      readonly kind: "environment"
      readonly environmentVariable: string
      readonly fingerprint: string
    }

export const NO_CODEVALANCHE_DESKTOP_RUN_CREDENTIAL: CodevalancheDesktopRunCredentialScope = Object.freeze({
  kind: "none",
})

function fingerprintCredential(value: string | undefined): string {
  return createHash("sha256").update(value ?? "").digest("hex")
}

/** Capture the exact external credential selected for one run without retaining its value. */
export function captureCodevalancheDesktopRunEnvironmentCredential(
  env: Readonly<Record<string, string | undefined>>,
  environmentVariable: string,
): CodevalancheDesktopRunCredentialScope {
  return {
    kind: "environment",
    environmentVariable,
    fingerprint: fingerprintCredential(env[environmentVariable]),
  }
}

/** Unrelated environment or provider changes do not affect this comparison. */
export function hasCodevalancheDesktopRunCredentialChanged(
  scope: CodevalancheDesktopRunCredentialScope,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return scope.kind === "environment"
    && fingerprintCredential(env[scope.environmentVariable]) !== scope.fingerprint
}
