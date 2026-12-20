import {
  tryWithCodevalancheDesktopPluginRegistryMutation,
  withCodevalancheDesktopPluginRegistryMutation,
} from "./plugins/codevalancheDesktopPluginRegistryMutation.ts"
import { mkdir, readFile, rm } from "node:fs/promises"
import path from "node:path"
import { writeFileAtomicDurable } from "../../desktop/bridge/durable-file-io.mjs"
import {
  CODEVALANCHE_DESKTOP_PLUGIN_PRIVATE_DIRECTORY_NAME,
  CODEVALANCHE_DESKTOP_PLUGIN_SECRETS_FILE_NAME,
  applyCodevalancheDesktopPluginSecrets,
  extractCodevalancheDesktopPluginSecrets,
  hasCodevalancheDesktopPluginPlaintextSecrets,
  hasCodevalancheDesktopPluginUnopenedLaunch,
  openCodevalancheDesktopPluginSecrets,
  sealCodevalancheDesktopPluginSecrets,
  type CodevalancheDesktopPluginSecrets,
} from "./plugins/codevalancheDesktopPluginSecrets.ts"
import {
  resolveCodevalancheSecretProtector,
  type CodevalancheSecretProtector,
} from "./codevalancheDesktopSecretAtRest.ts"
import {
  resolveCodevalancheDesktopSettingsPath,
  type CodevalancheDesktopSettingsLoaderEnv,
} from "./codevalancheDesktopSettingsLoader.ts"
import {
  CODEVALANCHE_DESKTOP_PLUGIN_REGISTRY_FORMAT,
  CODEVALANCHE_DESKTOP_PLUGIN_REGISTRY_FILE_NAME,
  createDefaultCodevalancheDesktopPluginRegistryDocument,
  createClosedCodevalancheDesktopPluginRegistryDocument,
  normalizeCodevalancheDesktopPluginRegistryDocument,
  type CodevalancheDesktopPluginRegistryDocument,
  type CodevalancheDesktopPluginPolicyRefusal,
} from "./codevalancheDesktopPluginRegistryModel.ts"

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

export type CodevalancheDesktopPluginRegistryStoreDeps = {
  /** Reads either store file: the open registry or the private secrets file. */
  readonly readText?: (filePath: string) => Promise<string>
  /** Writes either store file, atomically. */
  readonly writeText?: (filePath: string, contents: string) => Promise<void>
  /** Removes the private secrets file once no entry has a secret left. */
  readonly removeFile?: (filePath: string) => Promise<void>
  /**
   * Encrypts the private file's values at rest. Omitted: the platform default
   * (DPAPI on Windows, none elsewhere). `null`: plaintext, as before.
   */
  readonly secretProtector?: CodevalancheSecretProtector | null
}

function resolvePluginSecretProtector(
  env: CodevalancheDesktopSettingsLoaderEnv,
  deps: CodevalancheDesktopPluginRegistryStoreDeps,
): CodevalancheSecretProtector | null {
  return deps.secretProtector !== undefined
    ? deps.secretProtector
    : resolveCodevalancheSecretProtector(env as NodeJS.ProcessEnv)
}

export function resolveCodevalancheDesktopPluginRegistryPath(
  env: CodevalancheDesktopSettingsLoaderEnv = process.env as CodevalancheDesktopSettingsLoaderEnv,
): string | null {
  const settingsPath = resolveCodevalancheDesktopSettingsPath(env)
  if (!settingsPath) return null
  return path.join(path.dirname(settingsPath), CODEVALANCHE_DESKTOP_PLUGIN_REGISTRY_FILE_NAME)
}

/**
 * `<profile>/harness-private/plugin-secrets.json`: the private half of the
 * store (D7). See `codevalancheDesktopPluginSecrets.ts` for why this directory.
 *
 * The profile is `CODEVALANCHE_DESKTOP_USER_DATA_DIR` — the root whose
 * `harness-private` the shell hardens — and NOT necessarily the folder the
 * registry sits in: the shell sets `CODEVALANCHE_DESKTOP_SETTINGS_PATH` to a
 * legacy location when a profile's settings live there, and the registry
 * follows settings.json. Only without a profile locator (a bare test or dev
 * shell) does the registry's own folder stand in.
 */
export function resolveCodevalancheDesktopPluginSecretsPath(
  registryPath: string,
  env: CodevalancheDesktopSettingsLoaderEnv = {},
): string {
  const userDataDir = env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  const profileRoot = userDataDir && path.isAbsolute(userDataDir) ? path.resolve(userDataDir) : path.dirname(registryPath)
  return path.join(
    profileRoot,
    CODEVALANCHE_DESKTOP_PLUGIN_PRIVATE_DIRECTORY_NAME,
    CODEVALANCHE_DESKTOP_PLUGIN_SECRETS_FILE_NAME,
  )
}

/**
 * A read failure that is a plain ABSENCE — the first run, before anything was
 * ever installed. Everything else is a policy this process cannot read, and a
 * policy that cannot be read is not permission to load plugins (M5).
 */
function isCodevalancheDesktopPluginPolicyAbsence(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return code === "ENOENT" || code === "ENOTDIR"
}

export async function readCodevalancheDesktopPluginRegistry(
  env: CodevalancheDesktopSettingsLoaderEnv = process.env as CodevalancheDesktopSettingsLoaderEnv,
  deps: CodevalancheDesktopPluginRegistryStoreDeps = {},
) {
  return readCodevalancheDesktopPluginRegistryValue(env, deps)
}

async function readCodevalancheDesktopPluginRegistryValue(
  env: CodevalancheDesktopSettingsLoaderEnv = process.env as CodevalancheDesktopSettingsLoaderEnv,
  deps: CodevalancheDesktopPluginRegistryStoreDeps = {},
  migratePlaintextSecrets = true,
): Promise<{
  document: CodevalancheDesktopPluginRegistryDocument
  storePath: string | null
  exists: boolean
  /** Non-null means the document is the CLOSED one and nothing may be launched. */
  policyRefusal: CodevalancheDesktopPluginPolicyRefusal | null
}> {
  const storePath = resolveCodevalancheDesktopPluginRegistryPath(env)
  if (!storePath) {
    return {
      document: createDefaultCodevalancheDesktopPluginRegistryDocument(),
      storePath,
      exists: false,
      policyRefusal: null,
    }
  }
  let raw: string
  try {
    raw = await (deps.readText ?? ((filePath: string) => readFile(filePath, "utf8")))(storePath)
  } catch (error) {
    // Absent is the fresh install and keeps the built-in defaults. Unreadable
    // is a policy this process is not entitled to, and fails closed.
    return isCodevalancheDesktopPluginPolicyAbsence(error)
      ? { document: createDefaultCodevalancheDesktopPluginRegistryDocument(), storePath, exists: false, policyRefusal: null }
      : { document: createClosedCodevalancheDesktopPluginRegistryDocument(), storePath, exists: true, policyRefusal: "plugin_policy_unreadable" }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return {
      document: createClosedCodevalancheDesktopPluginRegistryDocument(),
      storePath,
      exists: true,
      policyRefusal: "plugin_policy_malformed",
    }
  }
  // `normalize...` answers a stranger's document with the permissive defaults,
  // which is right for a value passed in by a caller and wrong for the stored
  // policy: here the same shape mismatch means the file on disk is not this
  // registry's, and nothing it authorizes may be believed.
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)
    || (parsed as Record<string, unknown>).format !== CODEVALANCHE_DESKTOP_PLUGIN_REGISTRY_FORMAT) {
    return {
      document: createClosedCodevalancheDesktopPluginRegistryDocument(),
      storePath,
      exists: true,
      policyRefusal: "plugin_policy_unauthorized",
    }
  }
  const openDocument = normalizeCodevalancheDesktopPluginRegistryDocument(parsed)
  // The private half. Absent is a registry with no secret (or one an older
  // build wrote, whose values are still in the open file). Present but
  // unreadable or foreign is refused like the registry itself: a server must
  // not be launched with its credentials silently missing.
  const secretsPath = resolveCodevalancheDesktopPluginSecretsPath(storePath, env)
  let secrets: CodevalancheDesktopPluginSecrets = {}
  let plaintextPrivateValues = false
  let rawSecrets: string | null = null
  try {
    rawSecrets = await (deps.readText ?? ((filePath: string) => readFile(filePath, "utf8")))(secretsPath)
    const openedSecrets = await openCodevalancheDesktopPluginSecrets(rawSecrets, resolvePluginSecretProtector(env, deps))
    if (!openedSecrets.ok) {
      // A value this process cannot decrypt is a policy it cannot read: the
      // file is left exactly as it is, and nothing is launched without it.
      return {
        document: createClosedCodevalancheDesktopPluginRegistryDocument(),
        storePath,
        exists: true,
        policyRefusal: openedSecrets.reason === "unreadable" ? "plugin_policy_unreadable" : "plugin_policy_malformed",
      }
    }
    secrets = openedSecrets.secrets
    plaintextPrivateValues = openedSecrets.plaintextValues
  } catch (error) {
    if (!isCodevalancheDesktopPluginPolicyAbsence(error)) {
      return {
        document: createClosedCodevalancheDesktopPluginRegistryDocument(),
        storePath,
        exists: true,
        policyRefusal: "plugin_policy_unreadable",
      }
    }
  }
  if (hasCodevalancheDesktopPluginUnopenedLaunch(openDocument, secrets)) {
    return { document: createDefaultCodevalancheDesktopPluginRegistryDocument(), storePath, exists: true, policyRefusal: "plugin_policy_unreadable" }
  }
  const document = applyCodevalancheDesktopPluginSecrets(openDocument, secrets)
  if (migratePlaintextSecrets && hasCodevalancheDesktopPluginPlaintextSecrets(openDocument)) {
    // D7 migration: a registry an older build wrote holds token values in
    // the open file. Rewriting it moves them to the private file first and
    // only then blanks them here, so a failure leaves the values where they
    // were rather than nowhere; the next read tries again.
    // The write seals the private half too, so this one rewrite also moves a
    // plaintext private file (the at-rest migration below) to its encrypted form.
    return withCodevalancheDesktopPluginRegistryMutation(async () => {
      // Another writer may have committed since this read began. Never migrate
      // the stale copy over it; re-read both public/private halves under ownership.
      const latest = await readCodevalancheDesktopPluginRegistryValue(env, deps, false)
      if (!latest.policyRefusal) await writeCodevalancheDesktopPluginRegistry(latest.document, env, deps)
      return latest
    }, env)
  } else if (migratePlaintextSecrets && plaintextPrivateValues && resolvePluginSecretProtector(env, deps)) {
    // At-rest migration: a private file an older build wrote holds the values
    // in plaintext. Only that file is rewritten, in one atomic replace whose
    // values were decrypted back and compared first; any failure leaves the
    // plaintext file as it was, readable, and the next read tries again. A
    // read that must not migrate (the D7 re-read above, whose own write seals
    // every value) leaves it to its caller.
    // The slow part (DPAPI) runs outside the registry mutation lock -- the ONE
    // lock every save takes (`withCodevalancheDesktopPluginRegistryMutation`);
    // the replace runs under it and only when the file still holds the bytes
    // this read sealed, so a save that landed meanwhile is never overwritten
    // with older values. A lock already held or awaited means a save is in
    // flight: the read does not wait for it, and the next read tries again.
    try {
      const { secrets: privateSecrets } = extractCodevalancheDesktopPluginSecrets(document)
      const sealed = await sealCodevalancheDesktopPluginSecrets(privateSecrets, resolvePluginSecretProtector(env, deps))
      await tryWithCodevalancheDesktopPluginRegistryMutation(async () => {
        const current = await (deps.readText ?? ((filePath: string) => readFile(filePath, "utf8")))(secretsPath)
        if (current !== rawSecrets) return
        await (deps.writeText ?? writePluginRegistryFile)(secretsPath, sealed)
      }, env)
    } catch {
      // Left readable in plaintext; retried on the next read.
    }
  }
  return {
    document,
    storePath,
    exists: true,
    policyRefusal: null,
  }
}

// Every save holds the registry mutation lock for its whole write (both files);
// the at-rest migration above takes the same lock only when it is free.
export async function writeCodevalancheDesktopPluginRegistry(
  document: CodevalancheDesktopPluginRegistryDocument,
  env: CodevalancheDesktopSettingsLoaderEnv = process.env as CodevalancheDesktopSettingsLoaderEnv,
  deps: CodevalancheDesktopPluginRegistryStoreDeps = {},
) {
  return withCodevalancheDesktopPluginRegistryMutation(() => writeCodevalancheDesktopPluginRegistryValue(document, env, deps), env)
}

async function writeCodevalancheDesktopPluginRegistryValue(
  document: CodevalancheDesktopPluginRegistryDocument,
  env: CodevalancheDesktopSettingsLoaderEnv = process.env as CodevalancheDesktopSettingsLoaderEnv,
  deps: CodevalancheDesktopPluginRegistryStoreDeps = {},
): Promise<{ ok: true; storePath: string } | { ok: false; error: string }> {
  const storePath = resolveCodevalancheDesktopPluginRegistryPath(env)
  if (!storePath) return { ok: false, error: "plugin_registry_path_unavailable" }
  // The open file never holds a secret value (D7): names stay, values go to
  // the private directory, and the private file is written FIRST so the open
  // file is only ever blanked once the values are safely elsewhere.
  const { publicDocument, secrets } = extractCodevalancheDesktopPluginSecrets(
    normalizeCodevalancheDesktopPluginRegistryDocument(document),
  )
  const contents = `${JSON.stringify(publicDocument, null, 2)}\n`
  const writeText = deps.writeText ?? writePluginRegistryFile
  const secretsPath = resolveCodevalancheDesktopPluginSecretsPath(storePath, env)
  try {
    if (Object.keys(secrets).length > 0) {
      await writeText(secretsPath, await sealCodevalancheDesktopPluginSecrets(secrets, resolvePluginSecretProtector(env, deps)))
    } else {
      // A failed deletion must preserve the public row and report failure.
      await (deps.removeFile ?? ((filePath: string) => rm(filePath, { force: true })))(secretsPath)
    }
    await writeText(storePath, contents)
    return { ok: true, storePath }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "plugin_registry_write_failed" }
  }
}

async function writePluginRegistryFile(storePath: string, contents: string): Promise<void> {
  // 0o700 applies only to a directory this call creates (the private one on a
  // fresh profile) and only on POSIX; on Windows the shell's owner-only ACL
  // on `harness-private` is what keeps other accounts out.
  await mkdir(path.dirname(storePath), { recursive: true, mode: 0o700 })
  // The bytes are flushed before the rename (and the directory after it): a
  // power cut must not leave a torn file behind, which every read refuses as
  // `plugin_policy_malformed` (M5) until it is removed by hand.
  await writeFileAtomicDurable(storePath, contents, { mode: 0o600 })
}
