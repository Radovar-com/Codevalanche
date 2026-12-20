type CodevalancheDesktopWindowsSigningIdentityKind = "subject_dn" | "certificate_thumbprint"

export type CodevalancheDesktopWindowsSigningIdentityValidation =
  | {
      ok: true
      kind: CodevalancheDesktopWindowsSigningIdentityKind
      evidence: string
    }
  | {
      ok: false
      error: string
    }

export function validateCodevalancheDesktopWindowsSigningIdentity(
  value: string | null | undefined,
): CodevalancheDesktopWindowsSigningIdentityValidation {
  const identity = normalizeSigningIdentity(value)
  if (!identity) return { ok: false, error: "signing_identity_missing" }
  if (containsSecretLikeSigningValue(identity)) return { ok: false, error: "signing_identity_must_not_be_secret" }
  if (isPlaceholderSigningIdentity(identity)) return { ok: false, error: "signing_identity_placeholder" }

  if (/^[A-Fa-f0-9]{40}$/.test(identity) || /^[A-Fa-f0-9]{64}$/.test(identity)) {
    return { ok: true, kind: "certificate_thumbprint", evidence: `certificate thumbprint ${identity.length} hex chars` }
  }

  if (/^CN=[^,=]{3,}(?:,\s*[A-Z]{1,4}=[^,=]{2,})*$/i.test(identity)) {
    return { ok: true, kind: "subject_dn", evidence: "certificate subject distinguished name" }
  }

  return { ok: false, error: "signing_identity_unrecognized_format" }
}

function normalizeSigningIdentity(value: string | null | undefined): string {
  return String(value || "").trim()
}

function containsSecretLikeSigningValue(value: string): boolean {
  return /\b(?:API_KEY|TOKEN|SECRET|PASSWORD)\b\s*=/i.test(value)
    || /\bsk-[A-Za-z0-9_-]{6,}/.test(value)
    || /\bghp_[A-Za-z0-9_-]{6,}/.test(value)
}

function isPlaceholderSigningIdentity(value: string): boolean {
  return /^(?:1|true|yes|configured|dummy|test|todo|none|null|undefined|not-configured)$/i.test(value)
}
