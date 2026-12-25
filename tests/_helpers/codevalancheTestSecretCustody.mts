/**
 * Linux and macOS keep connector sign-ins and MCP secret values through the
 * packaged account-credential authority (Secret Service or Keychain) and refuse
 * the write when it is missing: nothing falls back to plaintext. A test profile
 * has neither the package nor a keyring, so this stages a stand-in authority.
 *
 * Only the OS custody is simulated. The manifest and hash admission, the
 * process, its stdin protocol and the stores that call it are the real ones. The
 * real Secret Service lane is tests/native/astra122-secret-service.test.mts.
 * Windows uses its own DPAPI and needs nothing here.
 */
import { createHash, randomBytes } from "node:crypto"
import { chmod, mkdir, writeFile } from "node:fs/promises"
import path from "node:path"

const EXECUTABLE = "codevalanche-account-credential-authority"

function authoritySource(keyHex: string): string {
  return `#!${process.execPath}
const { createCipheriv, createDecipheriv, randomBytes } = process.getBuiltinModule("node:crypto")
const key = Buffer.from("${keyHex}", "hex")
const seal = (value) => {
  const nonce = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key, nonce)
  return Buffer.concat([Buffer.from("v20"), nonce, cipher.update(value, "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64")
}
const open = (encoded) => {
  const blob = Buffer.from(encoded, "base64")
  const decipher = createDecipheriv("aes-256-gcm", key, blob.subarray(3, 15))
  decipher.setAuthTag(blob.subarray(-16))
  return Buffer.concat([decipher.update(blob.subarray(15, -16)), decipher.final()]).toString("utf8")
}
const openEach = (encoded) => { try { return open(encoded) } catch { return null } }
let text = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => { text += chunk })
process.stdin.on("end", () => {
  const { operation, payload } = JSON.parse(text)
  const run = { secretProtect: seal, secretUnprotect: open, secretUnprotectEach: openEach }[operation]
  try {
    process.stdout.write(JSON.stringify({ ok: true, values: payload.map(run) }))
  } catch {
    process.stdout.write(JSON.stringify({ ok: false, code: "decryption_failed" }))
    process.exitCode = 1
  }
})
`
}

/** Stages the stand-in under `directory`; the result goes into the environment the stores read. */
export async function stageCodevalancheTestSecretCustody(
  directory: string,
): Promise<{ CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH?: string }> {
  if (process.platform === "win32") return {}
  const resources = path.join(directory, "test-custody-resources")
  const packageRoot = path.join(resources, "runtime", "account-credentials")
  await mkdir(packageRoot, { recursive: true })
  const source = authoritySource(randomBytes(32).toString("hex"))
  await writeFile(path.join(packageRoot, EXECUTABLE), source)
  await chmod(path.join(packageRoot, EXECUTABLE), 0o700)
  await writeFile(path.join(packageRoot, `${EXECUTABLE}-package.json`), JSON.stringify({
    format: "codevalanche.account-credential-authority-package.v1",
    executable: EXECUTABLE,
    platform: process.platform,
    arch: process.arch,
    exeSha256: createHash("sha256").update(source).digest("hex"),
  }))
  return { CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH: resources }
}
