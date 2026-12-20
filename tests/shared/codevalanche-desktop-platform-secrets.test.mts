import assert from "node:assert/strict"
import path from "node:path"
import test from "node:test"
import { resolveCodevalancheSecretProtector, protectCodevalancheSecretsVerified } from "../../lib/desktop/codevalancheDesktopSecretAtRest.ts"

for (const platform of ["darwin", "linux"] as const) {
  test(`${platform}: missing native custody refuses writes and reads without plaintext fallback`, async () => {
    const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.resolve(`profile-fixture-${platform}`) }
    const protector = resolveCodevalancheSecretProtector(env, platform)
    assert.ok(protector, "null permits callers to store plaintext")
    await assert.rejects(protectCodevalancheSecretsVerified(protector, ["fixture-secret"]), /secret_at_rest_native_unavailable/u)
    await assert.rejects(protector.unprotect(["AQAAAA=="]), /secret_at_rest_native_unavailable/u)
    assert.ok(resolveCodevalancheSecretProtector({}, platform), "a missing profile must also fail closed")
    await assert.rejects(resolveCodevalancheSecretProtector({}, platform)!.protect(["fixture-secret"]), /secret_at_rest_profile_unavailable/u)
  })
}

test("platform selection isolates Windows, Mac and Linux protectors for copied profiles", () => {
  const env = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.resolve("shared-profile-fixture") }
  const protectors = ["win32", "darwin", "linux"].map(platform => resolveCodevalancheSecretProtector(env, platform as NodeJS.Platform))
  for (const protector of protectors) assert.ok(protector)
  assert.equal(new Set(protectors).size, 3)
  assert.equal(resolveCodevalancheSecretProtector(env, "win32"), protectors[0])
  assert.equal(resolveCodevalancheSecretProtector({}, "win32"), null)
})
