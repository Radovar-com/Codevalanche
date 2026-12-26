import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { resolveCodevalancheSecretProtector, protectCodevalancheSecretsVerified } from "../../lib/desktop/codevalancheDesktopSecretAtRest.ts"
import { createCodevalancheNativeSecretBatch, createCodevalancheNativeSecretProtector } from "../../lib/desktop/platform/codevalancheNativeSecretProtector.ts"

// Explicit native lane; no fake custody and no silent skip. Invoke under a
// disposable HOME + private D-Bus session with an unlocked Secret Service.
test("native custody: TypeScript and separately spawned authority processes share the OS keyring", async () => {
  assert.equal(process.env.RUN_NATIVE_SECRET_CUSTODY ?? process.env.RUN_NATIVE_SECRET_SERVICE, "1", "use the explicit isolated native lane")
  assert.ok(process.platform === "darwin" || process.platform === "linux")
  const binary = process.env.CODEVALANCHE_NATIVE_SECRET_HELPER
  assert.ok(binary)
  const root = await mkdtemp(path.join(os.tmpdir(), "astra122-native-secret-ts-"))
  try {
    const directory = path.join(root, "resources/runtime/account-credentials")
    await mkdir(directory, { recursive: true })
    const executable = path.join(directory, "codevalanche-account-credential-authority")
    await copyFile(binary, executable); await chmod(executable, 0o700)
    await writeFile(path.join(directory, "codevalanche-account-credential-authority-package.json"), JSON.stringify({ format: "codevalanche.account-credential-authority-package.v1", executable: path.basename(executable), platform: process.platform, arch: process.arch, exeSha256: createHash("sha256").update(await readFile(executable)).digest("hex") }))
    const env = { ...process.env, CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(root, "profile"), CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH: path.join(root, "resources") }
    const protector = resolveCodevalancheSecretProtector(env, process.platform)!
    assert.ok(protector)
    const values = ["native-ts-secret-α-🔐", "", "line\nquote\"slash\\"]
    const blobs = await protectCodevalancheSecretsVerified(protector, values)
    assert.ok(blobs.every(blob => Buffer.from(blob, "base64").subarray(0, 3).toString() === "v20"))
    const reopened = createCodevalancheNativeSecretProtector({ userDataDir: env.CODEVALANCHE_DESKTOP_USER_DATA_DIR, run: createCodevalancheNativeSecretBatch({ env, platform: process.platform }) })
    assert.deepEqual(await reopened.unprotect(blobs), values)
    const concurrent = await Promise.all(Array.from({ length: 8 }, (_, i) => protector.protect([`concurrent-${i}`])))
    assert.deepEqual(await reopened.unprotect(concurrent.flat()), Array.from({ length: 8 }, (_, i) => `concurrent-${i}`))
    const damaged = Buffer.from(blobs[0]!, "base64"); damaged[damaged.length - 1] ^= 1
    assert.deepEqual(await reopened.unprotectEach!([blobs[0]!, damaged.toString("base64")]), [values[0], null])
    await assert.rejects(reopened.unprotect([damaged.toString("base64")]), /decryption_failed/u)
    if (process.platform === "linux") {
    const unavailable = createCodevalancheNativeSecretProtector({ userDataDir: env.CODEVALANCHE_DESKTOP_USER_DATA_DIR, run: createCodevalancheNativeSecretBatch({ env: { ...env, DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent/astra122-bus" }, platform: process.platform }) })
    await assert.rejects(unavailable.protect(["never-plaintext"]), /secret_custody_service_unavailable/u)
    assert.equal(await readFile(path.join(env.CODEVALANCHE_DESKTOP_USER_DATA_DIR, ".secret-custody.lock"), "utf8"), "")
    // Lock the disposable collection after all successful operations. New
    // helper processes must now refuse, without replacing its existing key.
    const busArgs = ["call", "--session", "--dest", "org.freedesktop.secrets", "--object-path", "/org/freedesktop/secrets", "--method"]
    const alias = spawnSync("/usr/bin/gdbus", [...busArgs, "org.freedesktop.Secret.Service.ReadAlias", "default"], { env, encoding: "utf8" })
    assert.equal(alias.status, 0, alias.stderr)
    const collection = /objectpath '([^']+)'/u.exec(alias.stdout)?.[1]
    assert.ok(collection)
    const locked = spawnSync("/usr/bin/gdbus", [...busArgs, "org.freedesktop.Secret.Service.Lock", `["${collection}"]`], { env, encoding: "utf8" })
    assert.equal(locked.status, 0, locked.stderr)
    assert.ok(locked.stdout.includes(collection))
    // A locked keyring now asks the person to unlock it; this private session
    // has nobody to answer, so the prompt closes and the refusal says so.
    await assert.rejects(reopened.protect(["locked-keyring-secret"]), /secret_custody_unlock_dismissed/u)
    await assert.rejects(reopened.unprotect(blobs), /secret_custody_unlock_dismissed/u)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})
