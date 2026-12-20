import assert from "node:assert/strict"
import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto"
import test from "node:test"
import { createCodevalancheOsCryptSecretProtector, protectCodevalancheSecretsVerified } from "../../lib/desktop/codevalancheDesktopSecretAtRest.ts"
import { createCodevalancheNativeSecretProtector, type CodevalancheNativeSecretBatch } from "../../lib/desktop/platform/codevalancheNativeSecretProtector.ts"

// Inject only the native custody boundary. These are contract tests on this host,
// not claims that DPAPI, Keychain or a Secret Service daemon ran here.
for (const platform of ["win32", "darwin", "linux"] as const) {
  test(`${platform}: the shared interface preserves Unicode/empty values, rejects tampering and distinguishes a missing key`, async () => {
    const key = randomBytes(32)
    let unavailable = false
    const seal = (value: Buffer) => {
      if (unavailable) throw new Error("native_keyring_unavailable")
      const nonce = randomBytes(12)
      const cipher = createCipheriv("aes-256-gcm", key, nonce)
      return Buffer.concat([nonce, cipher.update(value), cipher.final(), cipher.getAuthTag()])
    }
    const open = (value: Buffer) => {
      if (unavailable) throw new Error("native_keyring_unavailable")
      const cipher = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12))
      cipher.setAuthTag(value.subarray(-16))
      return Buffer.concat([cipher.update(value.subarray(12, -16)), cipher.final()])
    }
    const native: CodevalancheNativeSecretBatch = async request => request.payload.map(value => {
      if (request.operation === "secretProtect") return seal(Buffer.from(value)).toString("base64")
      try { return open(Buffer.from(value, "base64")).toString("utf8") }
      catch (error) {
        if (unavailable || request.operation !== "secretUnprotectEach") throw error
        return null
      }
    })
    const wrappedKey = Buffer.concat([Buffer.from("DPAPI"), seal(key)]).toString("base64")
    const makeProtector = () => platform === "win32"
      ? createCodevalancheOsCryptSecretProtector({ userDataDir: "/fixture", readText: async () => JSON.stringify({ os_crypt: { encrypted_key: wrappedKey } }), dpapi: async (mode, values) => values.map(value => mode === "protect" ? seal(value) : open(value)) })
      : createCodevalancheNativeSecretProtector({ userDataDir: "/fixture", run: native })
    const protector = makeProtector()
    const values = ["api-key-α-🔐", "", "line\nquote\"slash\\"]
    const blobs = await protectCodevalancheSecretsVerified(protector, values)
    assert.deepEqual(await protector.unprotect(blobs), values)
    assert.ok(blobs.every(blob => !Buffer.from(blob, "base64").includes(Buffer.from(values[0]!))))
    assert.notEqual((await protector.protect([values[0]!]))[0], blobs[0])
    const damaged = Buffer.from(blobs[0]!, "base64"); damaged[0] ^= 1
    await assert.rejects(protector.unprotect([damaged.toString("base64")]))
    unavailable = true
    await assert.rejects(makeProtector().protect(["fresh-secret"]), /native_keyring_unavailable/u)
  })
}

test("native batches reject truncated and malformed responses before stores can persist them", async () => {
  for (const answer of [[], [null], ["one", "extra"], [7]]) {
    const protector = createCodevalancheNativeSecretProtector({ userDataDir: "/fixture", run: async () => answer as Array<string | null> })
    await assert.rejects(protectCodevalancheSecretsVerified(protector, ["fixture-secret"]))
  }
})
