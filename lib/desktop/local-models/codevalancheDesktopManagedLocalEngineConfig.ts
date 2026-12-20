import { getEnvironment } from '../../config/environment.ts'
import os from "node:os"
import path from "node:path"

import { CODEVALANCHE_DESKTOP_USER_DATA_DIR_ENV } from "../codevalancheDesktopSidecarLaunchEnvironment.ts"
import type { CodevalancheManagedEnginePaths } from "../codevalancheDesktopManagedLocalEngineTypes.ts"
import {
  codevalancheDesktopWindowsRoamingAppRoot,
  resolveCodevalancheDesktopPlatformUserDataRoot,
  type CodevalancheDesktopUserDataRootDeps,
} from "../codevalancheDesktopUserDataRoot.ts"

export const CODEVALANCHE_MANAGED_ENGINE_DEFAULT_PORT = 11540
export const CODEVALANCHE_MANAGED_ENGINE_NAME = "node-llama-cpp"
export const CODEVALANCHE_MANAGED_ENGINE_SIDECAR_READY_TIMEOUT_MS = 20_000
export const CODEVALANCHE_MANAGED_ENGINE_GPU_ENV = "CODEVALANCHE_MANAGED_ENGINE_GPU"
export const CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS_ENV = "CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS"
export const CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS_PREFIX = "CODEVALANCHE_MANAGED_ENGINE_GPU_LAYERS_"
export const CODEVALANCHE_MANAGED_ENGINE_REQUIRE_GPU_ENV = "CODEVALANCHE_MANAGED_ENGINE_REQUIRE_GPU"

const CODEVALANCHE_MANAGED_ENGINE_PORT_ENV = "CODEVALANCHE_MANAGED_ENGINE_PORT"
const CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE_ENV = "CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE"

const CODEVALANCHE_ENV_PREFIX = "CODEVALANCHE_"
const CREATOR_ENV_PREFIX = "CREATOR_"

/**
 * F-01 — reads BOTH spellings, at every read, on purpose.
 *
 * `lib/desktop/runtime-shared/legacy-env-bridge.cjs` mirrors `CREATOR_*` onto
 * `CODEVALANCHE_*` exactly once, from an `Object.keys()` snapshot taken when it
 * runs. `scripts/codevalanche-dev.mjs` runs it before spawning `next dev`, and
 * Next loads `.env.local` strictly afterwards — so an owner machine that still
 * spells these variables `CREATOR_*` in that file mirrors NOTHING, and every
 * read below used to fall through to the INSTALLED defaults: port 11540 and
 * `<userData>/codevalanche-models`. Dev then shared the installed engine and the
 * installed 37 GB model store.
 *
 * A resolver that checks both names cannot be defeated by load order, which is
 * why this is preferred over moving the bridge call. The bridge stays for the
 * ~2000 unrelated read sites; this is the isolation-critical handful.
 *
 * Precedence is fixed: an explicitly set current name always wins, so a machine
 * carrying both spellings behaves the way its newer configuration says.
 */
function readCodevalancheManagedEngineEnv(
  env: NodeJS.ProcessEnv,
  currentName: string,
): string | undefined {
  const current = env[currentName]?.trim()
  if (current) return current
  if (!currentName.startsWith(CODEVALANCHE_ENV_PREFIX)) return undefined
  const legacy = env[CREATOR_ENV_PREFIX + currentName.slice(CODEVALANCHE_ENV_PREFIX.length)]?.trim()
  return legacy || undefined
}

export function resolveCodevalancheManagedLocalEnginePaths(
  env: NodeJS.ProcessEnv = getEnvironment(),
  deps: CodevalancheDesktopUserDataRootDeps = {},
): CodevalancheManagedEnginePaths {
  const userDataRoot = path.resolve(/*turbopackIgnore: true*/
    readCodevalancheManagedEngineEnv(env, CODEVALANCHE_DESKTOP_USER_DATA_DIR_ENV) ||
      (env.APPDATA ? path.join(env.APPDATA, "Codevalanche Desktop") : "") ||
      (env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "Codevalanche Desktop") : "") ||
      resolveCodevalancheDesktopPlatformUserDataRoot({
        home: (deps.homedir ?? os.homedir)(),
        platform: deps.platform ?? process.platform,
        windowsHomeRoot: codevalancheDesktopWindowsRoamingAppRoot,
      }),
  )
  const modelStoreOverride = readCodevalancheManagedEngineEnv(env, CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE_ENV)
  return {
    userDataRoot,
    engineRoot: path.join(/*turbopackIgnore: true*/ userDataRoot, "codevalanche-engine"),
    modelStoreRoot: modelStoreOverride ? path.resolve(/*turbopackIgnore: true*/ modelStoreOverride) : path.join(/*turbopackIgnore: true*/ userDataRoot, "codevalanche-models"),
  }
}

export type CodevalancheDevManagedLocalEngineIsolationVerdict = {
  readonly ok: boolean
  readonly reasons: readonly string[]
  readonly port: number
  readonly userDataRoot: string
  readonly modelStoreRoot: string
}

/**
 * Dev-only startup assertion: a development server must never address the
 * INSTALLED engine port or the INSTALLED model store.
 *
 * Sharing either one is not a cosmetic mistake. A dev process on 11540 issues
 * authenticated model start/stop/pull commands to the engine the owner is
 * actually using, and a dev process on the installed store can publish, quarantine
 * or reclaim tens of gigabytes of real model artifacts.
 *
 * The rule is "explicit locators, or refuse": isolation must be stated, never
 * inferred, because every implicit fallback in this file resolves to the
 * installed shape. Both spellings satisfy it — see
 * `readCodevalancheManagedEngineEnv`.
 */
export function assertCodevalancheDevManagedLocalEngineIsolation(
  env: NodeJS.ProcessEnv = getEnvironment(),
  deps: CodevalancheDesktopUserDataRootDeps = {},
): CodevalancheDevManagedLocalEngineIsolationVerdict {
  const reasons: string[] = []
  const port = resolveCodevalancheManagedLocalEnginePort(env)
  const paths = resolveCodevalancheManagedLocalEnginePaths(env, deps)

  if (port === CODEVALANCHE_MANAGED_ENGINE_DEFAULT_PORT) {
    reasons.push(
      `dev would use the installed engine port ${CODEVALANCHE_MANAGED_ENGINE_DEFAULT_PORT}: ` +
        `set ${CODEVALANCHE_MANAGED_ENGINE_PORT_ENV} to a different port`,
    )
  }

  const hasExplicitUserDataRoot = Boolean(
    readCodevalancheManagedEngineEnv(env, CODEVALANCHE_DESKTOP_USER_DATA_DIR_ENV),
  )
  const hasExplicitModelStore = Boolean(
    readCodevalancheManagedEngineEnv(env, CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE_ENV),
  )
  if (!hasExplicitUserDataRoot && !hasExplicitModelStore) {
    reasons.push(
      `dev would use the installed model store ${paths.modelStoreRoot}: set ` +
        `${CODEVALANCHE_DESKTOP_USER_DATA_DIR_ENV} (user data root) or ` +
        `${CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE_ENV} (model store)`,
    )
  }

  return {
    ok: reasons.length === 0,
    reasons,
    port,
    userDataRoot: paths.userDataRoot,
    modelStoreRoot: paths.modelStoreRoot,
  }
}

/**
 * The one place the managed engine's endpoint is composed.
 *
 * Settings, status, the HTTP client and model invocation all resolve through
 * here, so they cannot end up pointing at different instances when the port is
 * overridden. Nothing else may build or compare this URL from a literal.
 */
export function resolveCodevalancheManagedLocalEngineBaseUrl(env: NodeJS.ProcessEnv = getEnvironment()): string {
  return `http://127.0.0.1:${resolveCodevalancheManagedLocalEnginePort(env)}`
}

/** True when a configured base URL addresses this Codevalanche's managed engine. */
export function isCodevalancheManagedLocalEngineBaseUrl(
  baseUrl: string | null | undefined,
  env: NodeJS.ProcessEnv = getEnvironment(),
): boolean {
  if (!baseUrl) return false
  return normalizeCodevalancheManagedLocalEngineBaseUrl(baseUrl) ===
    normalizeCodevalancheManagedLocalEngineBaseUrl(resolveCodevalancheManagedLocalEngineBaseUrl(env))
}

function normalizeCodevalancheManagedLocalEngineBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "").toLowerCase()
}

export function resolveCodevalancheManagedLocalEnginePort(env: NodeJS.ProcessEnv = getEnvironment()): number {
  const raw = readCodevalancheManagedEngineEnv(env, CODEVALANCHE_MANAGED_ENGINE_PORT_ENV)
  if (!raw) return CODEVALANCHE_MANAGED_ENGINE_DEFAULT_PORT
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) return CODEVALANCHE_MANAGED_ENGINE_DEFAULT_PORT
  return parsed
}
