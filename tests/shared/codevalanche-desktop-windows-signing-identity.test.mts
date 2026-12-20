import assert from "node:assert/strict"
import test from "node:test"

import {
  validateCodevalancheDesktopWindowsSigningIdentity,
} from "../../lib/desktop/codevalancheDesktopWindowsSigningIdentity.ts"

test("validateCodevalancheDesktopWindowsSigningIdentity accepts subject distinguished names", () => {
  const result = validateCodevalancheDesktopWindowsSigningIdentity("CN=Codevalanche Desktop, O=Codevalanche")

  assert.equal(result.ok, true)
  if (result.ok) {
    assert.equal(result.kind, "subject_dn")
    assert.match(result.evidence, /subject distinguished name/)
  }
})

test("validateCodevalancheDesktopWindowsSigningIdentity accepts SHA1 and SHA256 thumbprints", () => {
  const sha1 = validateCodevalancheDesktopWindowsSigningIdentity("A".repeat(40))
  const sha256 = validateCodevalancheDesktopWindowsSigningIdentity("b".repeat(64))

  assert.equal(sha1.ok, true)
  assert.equal(sha256.ok, true)
  if (sha1.ok) assert.equal(sha1.kind, "certificate_thumbprint")
  if (sha256.ok) assert.equal(sha256.kind, "certificate_thumbprint")
})

test("validateCodevalancheDesktopWindowsSigningIdentity rejects placeholders", () => {
  for (const value of ["", "true", "1", "configured", "dummy", "not-configured"]) {
    const result = validateCodevalancheDesktopWindowsSigningIdentity(value)

    assert.equal(result.ok, false, `${value} must not prove signing readiness`)
  }
})

test("validateCodevalancheDesktopWindowsSigningIdentity rejects secret-like values", () => {
  for (const value of ["API_KEY=secret", "TOKEN=secret", "sk-secret123456", "ghp_secret123456"]) {
    const result = validateCodevalancheDesktopWindowsSigningIdentity(value)

    assert.equal(result.ok, false, `${value} must not be accepted`)
    if (!result.ok) assert.match(result.error, /secret/)
  }
})

test("validateCodevalancheDesktopWindowsSigningIdentity rejects unrecognized text", () => {
  const result = validateCodevalancheDesktopWindowsSigningIdentity("Codevalanche Desktop")

  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.error, "signing_identity_unrecognized_format")
})
