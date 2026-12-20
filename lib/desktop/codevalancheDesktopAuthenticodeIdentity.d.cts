/**
 * Types for the canonical Windows Authenticode signer probe.
 *
 * The implementation lives in `codevalancheDesktopAuthenticodeIdentity.cjs` and is
 * shared by the build host and the shipped Electron main process. This
 * declaration must never grow logic of its own.
 */

export type CodevalancheDesktopAuthenticodeIdentity =
  | { status: "valid"; subjectSha256: string; thumbprintSha256: string }
  | { status: "unsigned_ci"; subjectSha256: null; thumbprintSha256: null }

export declare function readCodevalancheProcessSupervisorAuthenticodeIdentity(
  executablePath: string,
  timeoutMs?: number,
): CodevalancheDesktopAuthenticodeIdentity

/** The same probe without holding the caller's thread (#167). */
export declare function readCodevalancheProcessSupervisorAuthenticodeIdentityAsync(
  executablePath: string,
  timeoutMs?: number,
): Promise<CodevalancheDesktopAuthenticodeIdentity>
