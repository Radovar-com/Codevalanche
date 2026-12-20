import { spawnCodevalancheBackgroundProcess } from "./codevalancheBackgroundProcess.ts"
import { createHash } from "node:crypto"
import { lstat, readFile } from "node:fs/promises"
import path from "node:path"
import type { CodevalancheSecretProtector } from "../codevalancheDesktopSecretAtRest.ts"

type CodevalancheNativeSecretRequest = Readonly<{
  operation: "secretProtect" | "secretUnprotect" | "secretUnprotectEach"
  userDataPath: string
  applicationName: "creator-desktop"
  payload: readonly string[]
}>
export type CodevalancheNativeSecretBatch = (request: CodevalancheNativeSecretRequest) => Promise<Array<string | null>>

/** One custody interface for both native backends. A failed service is never an absent value. */
export function createCodevalancheNativeSecretProtector(options: Readonly<{
  userDataDir: string
  run: CodevalancheNativeSecretBatch
}>): CodevalancheSecretProtector {
  const run = async (operation: CodevalancheNativeSecretRequest["operation"], values: readonly string[]) => {
    if (values.length === 0) return []
    const opened = await options.run({ operation, userDataPath: options.userDataDir, applicationName: "creator-desktop", payload: values })
    if (opened.length !== values.length || opened.some(value => value !== null && typeof value !== "string")) {
      throw new Error("secret_at_rest_native_invalid_response")
    }
    return opened
  }
  const strict = async (operation: "secretProtect" | "secretUnprotect", values: readonly string[]): Promise<string[]> => {
    const result = await run(operation, values)
    if (result.some(value => value === null)) throw new Error("secret_at_rest_value_unreadable")
    return result as string[]
  }
  return {
    protect: values => strict("secretProtect", values),
    unprotect: values => strict("secretUnprotect", values),
    unprotectEach: values => run("secretUnprotectEach", values),
  }
}

/** The shell already stages and admits this authority. No PATH/cwd executable lookup. */
export function createCodevalancheNativeSecretBatch(options: Readonly<{
  env: NodeJS.ProcessEnv
  platform: NodeJS.Platform
  arch?: string
}>): CodevalancheNativeSecretBatch {
  return async request => {
    const resources = options.env.CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH?.trim()
    if (!resources || !path.isAbsolute(resources)) throw new Error("secret_at_rest_native_unavailable")
    const executableName = "codevalanche-account-credential-authority"
    const directory = path.join(resources, "runtime", "account-credentials")
    const executable = path.join(directory, executableName)
    try {
      const manifestPath = path.join(directory, "codevalanche-account-credential-authority-package.json")
      const [exeStat, manifestStat] = await Promise.all([lstat(executable), lstat(manifestPath)])
      if (!exeStat.isFile() || !manifestStat.isFile() || exeStat.isSymbolicLink() || manifestStat.isSymbolicLink()) throw new Error()
      const [bytes, manifestText] = await Promise.all([readFile(executable), readFile(manifestPath, "utf8")])
      const manifest = JSON.parse(manifestText) as Record<string, unknown>
      if (manifest.format !== "codevalanche.account-credential-authority-package.v1"
        || manifest.executable !== executableName || manifest.platform !== options.platform
        || manifest.arch !== (options.arch ?? process.arch)
        || typeof manifest.exeSha256 !== "string" || !/^[a-f0-9]{64}$/u.test(manifest.exeSha256)
        || createHash("sha256").update(bytes).digest("hex") !== manifest.exeSha256) throw new Error()
    } catch { throw new Error("secret_at_rest_native_unavailable") }
    return new Promise((resolve, reject) => {
      // Keep the desktop environment's bus/keyring identity, without provider tokens.
      const env = {} as NodeJS.ProcessEnv
      for (const name of ["HOME", "USER", "LOGNAME", "TMPDIR", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "LANG", "LC_ALL"]) {
        if (options.env[name]) env[name] = options.env[name]
      }
      const child = spawnCodevalancheBackgroundProcess(executable, [], { env, stdio: ["pipe", "pipe", "pipe"] })
      const chunks: Buffer[] = []
      let size = 0
      let settled = false
      const finish = (error?: Error, values?: Array<string | null>) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error) reject(error)
        else resolve(values ?? [])
      }
      const timer = setTimeout(() => { child.kill(); finish(new Error("secret_at_rest_native_timeout")) }, 30_000)
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length
        if (size > 4 * 1024 * 1024) { child.kill(); finish(new Error("secret_at_rest_native_invalid_response")) }
        else chunks.push(chunk)
      })
      child.stderr.on("data", () => undefined)
      child.stdin.on("error", () => undefined)
      child.on("error", () => finish(new Error("secret_at_rest_native_unavailable")))
      child.on("close", code => {
        try {
          const response = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { ok?: unknown; values?: unknown; code?: unknown }
          if (response.ok !== true || code !== 0) {
            const typed = typeof response.code === "string" && /^(secret_custody_|keychain_|encryption_|decryption_)[a-z_]+$/u.test(response.code)
              ? response.code : "secret_at_rest_native_failed"
            finish(new Error(typed))
            return
          }
          if (!Array.isArray(response.values) || response.values.length !== request.payload.length || response.values.some(value => value !== null && typeof value !== "string")) throw new Error()
          finish(undefined, response.values as Array<string | null>)
        } catch { finish(new Error("secret_at_rest_native_invalid_response")) }
      })
      child.stdin.end(JSON.stringify(request))
    })
  }
}
