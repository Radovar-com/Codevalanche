// CV-020 (security audit, 17 Oct 2026): the Ed25519 trust anchors for the
// signed harness manifest, the signed model catalog and the runtime packs are
// COMPILED INTO THE APPLICATION here.
//
// Before this, each verifier read its public keys from
// `<resources>/runtime-packs/*.pem|*.json` at run time. Those files sit in the
// install directory next to the code they authorize: replacing the key file
// (or pointing CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH at another one)
// let a self-signed manifest, catalog or pack descriptor verify.
//
// The resource files are still read, but they can only NARROW the set below:
// a key the file names that is not compiled here is ignored, and a file that
// names none of these keys trusts nothing. A rotation therefore ships in code
// (and tests/codevalanche-desktop-trust-anchors.test.mts pins these constants to
// the committed files, so the two can never drift silently).

import crypto from "node:crypto"

/** desktop/runtime-packs/codevalanche-harness-manifest-trusted-keys.json, compiled in. */
export const CODEVALANCHE_COMPILED_HARNESS_MANIFEST_TRUSTED_KEYS: readonly { readonly id: string; readonly role: "owner" | "robot"; readonly publicKeyPem: string }[] = Object.freeze([
  Object.freeze({
    id: "owner-20261009",
    role: "owner" as const,
    publicKeyPem: "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAhMG2Kj2yZZBHMIqj1hr/iB1DRfGRMB09NnhvTRJ0mE0=\n-----END PUBLIC KEY-----\n",
  }),
  Object.freeze({
    id: "robot-20261010",
    role: "robot" as const,
    publicKeyPem: "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAHBd3vdvLWDpZ1IIMvulAD1vnoXDij6Au/Y3oIkHGpY4=\n-----END PUBLIC KEY-----\n",
  }),
  Object.freeze({
    id: "robot-local-20261212",
    role: "robot" as const,
    publicKeyPem: "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAOLC8oRql48HH6NAjiSX3PswE2az5hZz/ugPNNMHrsOk=\n-----END PUBLIC KEY-----\n",
  }),
])

/** desktop/runtime-packs/codevalanche-pack-signing-public.pem, compiled in. */
export const CODEVALANCHE_COMPILED_RUNTIME_PACK_SIGNING_PUBLIC_KEY_PEM =
  "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA2FN3niA+zrMgKrgsBaBuzQzZCVhHvkiN3zBJ3WcfP3U=\n-----END PUBLIC KEY-----\n"

// Tests that sign their own fixtures name their own anchors through
// `overrideCodevalancheTrustAnchorsForTests` - CODE only, never a file or an
// environment variable, so nothing outside the process's own code can reach it.
// tests/codevalanche-desktop-trust-anchors.test.mts pins that no product source
// calls it.
let testAnchors: { harness?: readonly string[]; pack?: string } | null = null

export function overrideCodevalancheTrustAnchorsForTests(anchors: { harness?: readonly string[]; pack?: string }): () => void {
  const previous = testAnchors
  testAnchors = { ...anchors }
  return () => { testAnchors = previous }
}

function compiledHarnessKeyPems(): readonly string[] {
  return [...CODEVALANCHE_COMPILED_HARNESS_MANIFEST_TRUSTED_KEYS.map((key) => key.publicKeyPem), ...(testAnchors?.harness ?? [])]
}

function compiledPackKeyPem(): string {
  return testAnchors?.pack ?? CODEVALANCHE_COMPILED_RUNTIME_PACK_SIGNING_PUBLIC_KEY_PEM
}

function spki(pem: string): string | null {
  try {
    const key = crypto.createPublicKey(pem)
    return key.asymmetricKeyType === "ed25519" ? key.export({ type: "spki", format: "der" }).toString("base64") : null
  } catch {
    return null
  }
}

/**
 * The harness/catalog keys a resource file may use: only those that are ALSO
 * compiled in. `compiled` is a parameter so tests can name their own anchors;
 * production callers never pass it.
 */
export function narrowCodevalancheHarnessManifestTrustedKeyPems(
  fileKeyPems: readonly string[],
  compiled: readonly string[] = compiledHarnessKeyPems(),
): string[] {
  const anchors = new Set(compiled.map(spki).filter((value): value is string => value !== null))
  return fileKeyPems.filter((pem) => {
    const value = spki(pem)
    return value !== null && anchors.has(value)
  })
}

/**
 * The runtime-pack signing key a resource file may name: the compiled key when
 * the file names exactly it, otherwise `null` (nothing verifies).
 */
export function narrowCodevalancheRuntimePackSigningKeyPem(
  filePem: string,
  compiled: string = compiledPackKeyPem(),
): string | null {
  const value = spki(filePem)
  return value !== null && value === spki(compiled) ? compiled : null
}
