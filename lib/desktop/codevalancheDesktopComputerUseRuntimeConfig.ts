import { createHash } from "node:crypto"
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import { codevalancheDesktopPlatform } from "./codevalancheDesktopPlatform.ts"

import { CODEVALANCHE_DESKTOP_COMPUTER_USE_HOST_EXE_ENV } from "./codevalancheDesktopSidecarLaunchEnvironment.ts"

export const CODEVALANCHE_DESKTOP_COMPUTER_USE_HOST_ENV = CODEVALANCHE_DESKTOP_COMPUTER_USE_HOST_EXE_ENV

export type CodevalancheDesktopComputerUseRuntimeConfig = Readonly<{
  executablePath: string
  stateDir: string
}>

export function resolveCodevalancheDesktopComputerUseRuntimeConfig(input: {
  env: NodeJS.ProcessEnv
  cwd?: string
  platform?: NodeJS.Platform
  isFile?: (candidate: string) => boolean
}): CodevalancheDesktopComputerUseRuntimeConfig | null {
  const isFile = input.isFile ?? ((candidate: string) => existsSync(/*turbopackIgnore: true*/ candidate))
  const platform = input.platform ?? process.platform
  const cwd = path.resolve(/*turbopackIgnore: true*/ input.cwd ?? process.cwd())
  const executableName = codevalancheDesktopPlatform(platform).executableName("codevalanche-computer-use-host")
  const declared = input.env[CODEVALANCHE_DESKTOP_COMPUTER_USE_HOST_ENV]?.trim()
  const allowCheckoutBinary = input.env.CODEVALANCHE_DESKTOP_COMPUTER_USE_DEV === "1"
  const candidates = [
    declared && path.isAbsolute(declared) ? path.resolve(/*turbopackIgnore: true*/ declared) : null,
    allowCheckoutBinary
      ? path.join(/*turbopackIgnore: true*/ cwd, "desktop", "native", "rust", "computer-use", "target", "release", executableName)
      : null,
    allowCheckoutBinary
      ? path.join(/*turbopackIgnore: true*/ cwd, "desktop", "native", "rust", "computer-use", "target", "debug", executableName)
      : null,
  ].filter((candidate): candidate is string => Boolean(candidate))
  const packagedResources = input.env.CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH?.trim()
  const executablePath = candidates.find((candidate) =>
    isFile(candidate)
    && (!packagedResources || verifyPackagedComputerUseBinary(candidate, packagedResources))
  )
  const userDataDir = input.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR?.trim()
  if (!executablePath || !userDataDir || !path.isAbsolute(userDataDir)) return null
  return {
    executablePath,
    stateDir: path.join(/*turbopackIgnore: true*/ path.resolve(/*turbopackIgnore: true*/ userDataDir), "computer-use"),
  }
}

function verifyPackagedComputerUseBinary(executablePath: string, resourcesPath: string): boolean {
  if (!path.isAbsolute(resourcesPath)) return false
  try {
    const resourcesRoot = realpathSync(/*turbopackIgnore: true*/ resourcesPath)
    const before = lstatSync(/*turbopackIgnore: true*/ executablePath)
    if (!before.isFile() || before.isSymbolicLink()) return false
    const executable = realpathSync(/*turbopackIgnore: true*/ executablePath)
    const relative = path.relative(resourcesRoot, executable)
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return false
    const manifestPath = path.join(/*turbopackIgnore: true*/ path.dirname(executable), "computer-use-manifest.json")
    const manifestBefore = lstatSync(/*turbopackIgnore: true*/ manifestPath)
    if (!manifestBefore.isFile() || manifestBefore.isSymbolicLink()) return false
    const manifest = JSON.parse(readFileSync(/*turbopackIgnore: true*/ manifestPath, "utf8")) as Record<string, unknown>
    if (manifest.format !== "codevalanche-computer-use-package/v1"
      || manifest.binary !== path.basename(executable)
      || typeof manifest.sha256 !== "string"
      || !/^[a-f0-9]{64}$/u.test(manifest.sha256)) {
      return false
    }
    const observed = createHash("sha256").update(readFileSync(/*turbopackIgnore: true*/ executable)).digest("hex")
    return observed === manifest.sha256
  } catch {
    return false
  }
}
