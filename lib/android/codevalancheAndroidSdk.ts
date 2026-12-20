import fs from "node:fs/promises"
import path from "node:path"
import os from "node:os"
import { AndroidDeviceError, type AndroidSdk, type AndroidImage } from "./codevalancheAndroidContracts.ts"

const exists = async (file: string) =>
  fs.stat(file).then(
    (value) => value.isFile(),
    () => false,
  )
export const ANDROID_AVD_STORAGE_BYTES = 8 * 1024 ** 3
export const ANDROID_FREE_DISK_FLOOR_BYTES = 15 * 1024 ** 3
// 8 GiB for the private Pixel's writable data plus 15 GiB left free for the host.
export const ANDROID_DEVICE_REQUIRED_BYTES = ANDROID_AVD_STORAGE_BYTES + ANDROID_FREE_DISK_FLOOR_BYTES

export function isAndroidAccelerationUsable(output: string): boolean {
  if (/\b(?:not|disabled|unavailable|unsupported|failed|failure|error|cannot)\b/i.test(output)) return false
  // Google's documented macOS success uses framed status 0 and the HVF version.
  const lines = output.split(/\r?\n/).map((line) => line.trim())
  const macSuccess = lines.some(
    (line, index) =>
      line === "accel:" &&
      lines[index + 1] === "0" &&
      /^Hypervisor\.Framework OS X Version \d+(?:\.\d+)*$/i.test(lines[index + 2] ?? "") &&
      lines[index + 3] === "accel",
  )
  if (macSuccess) return true
  return lines.some((line) =>
    /^(?:WHPX|AEHD|GVM|KVM|HAXM|Hypervisor\.Framework)\b[^\r\n]*\b(?:installed and usable|is usable)[.!]?$/i.test(line),
  )
}
export async function detectAndroidSdk(
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; home?: string; explicit?: string } = {},
): Promise<AndroidSdk | null> {
  const env = options.env ?? process.env,
    platform = options.platform ?? process.platform,
    home = options.home ?? os.homedir()
  const roots = [
    options.explicit,
    env.ANDROID_HOME,
    env.ANDROID_SDK_ROOT,
    platform === "win32"
      ? path.join(env.LOCALAPPDATA ?? path.join(home, "AppData", "Local"), "Android", "Sdk")
      : path.join(home, "Library", "Android", "sdk"),
  ]
  for (const candidate of [...new Set(roots.filter((root): root is string => !!root && path.isAbsolute(root)))]) {
    const root = await fs.realpath(candidate).catch(() => null)
    if (!root) continue
    const suffix = platform === "win32" ? ".exe" : "",
      emulator = path.join(root, "emulator", `emulator${suffix}`),
      adb = path.join(root, "platform-tools", `adb${suffix}`)
    if (!(await exists(emulator)) || !(await exists(adb))) continue
    const versions = await fs.readdir(path.join(root, "cmdline-tools")).catch(() => [])
    versions.sort((a, b) => (a === "latest" ? -1 : b === "latest" ? 1 : b.localeCompare(a, "en", { numeric: true })))
    let avdManagerJar: string | null = null
    for (const version of versions) {
      const jar = path.join(root, "cmdline-tools", version, "lib", "avdmanager-classpath.jar")
      if (await exists(jar)) {
        avdManagerJar = jar
        break
      }
    }
    const images: AndroidImage[] = []
    const base = path.join(root, "system-images")
    for (const api of (await fs.readdir(base).catch(() => [])).filter((name) => /^android-\d+(\.\d+)?$/.test(name))) {
      for (const abi of ["x86_64", "arm64-v8a"]) {
        const properties = path.join(base, api, "google_apis", abi, "source.properties")
        if (await exists(properties))
          images.push({ id: `system-images;${api};google_apis;${abi}`, api: Number(api.slice(8)), abi })
      }
    }
    images.sort((a, b) => b.api - a.api)
    return { root, emulator, adb, avdManagerJar, images }
  }
  return null
}
export function androidEmulatorArguments(input: { avd: string; consolePort: number; grpcPort: number }): string[] {
  if (
    !/^codevalanche_[a-z0-9_]+$/.test(input.avd) ||
    !Number.isInteger(input.consolePort) ||
    input.consolePort < 5554 ||
    input.consolePort > 5682 ||
    input.consolePort % 2 ||
    !Number.isInteger(input.grpcPort) ||
    input.grpcPort < 1024 ||
    input.grpcPort > 65535 ||
    [input.consolePort, input.consolePort + 1].includes(input.grpcPort)
  )
    throw new AndroidDeviceError("input")
  return [
    "-avd",
    input.avd,
    "-no-window",
    "-no-audio",
    "-no-snapshot",
    "-no-boot-anim",
    "-accel",
    "on",
    "-gpu",
    "auto",
    "-ports",
    `${input.consolePort},${input.consolePort + 1}`,
    "-grpc",
    String(input.grpcPort),
    "-grpc-use-token",
  ]
}
export async function androidFreeBytes(directory: string): Promise<number> {
  let target = path.resolve(directory)
  while (
    !(await fs.stat(target).then(
      (stat) => stat.isDirectory(),
      () => false,
    ))
  ) {
    const parent = path.dirname(target)
    if (parent === target) throw new AndroidDeviceError("space")
    target = parent
  }
  const stat = await fs.statfs(target)
  return stat.bavail * stat.bsize
}
export function assertAndroidSpace(free: number, required: number): void {
  if (!Number.isFinite(free) || !Number.isFinite(required) || free < required || required < 0)
    throw new AndroidDeviceError("space")
}
