import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { androidChildEnvironment, runAndroidCommand } from "./codevalancheAndroidProcesses.ts"

export const ANDROID_MINIMUM_JAVA_VERSION = 17
export type AndroidJava = {
  executable: string
  version: number
  source: "java_home" | "android_studio" | "path"
}
export type AndroidJavaStatus = { available: boolean; version: number | null; minimumVersion: number }

type JavaOptions = {
  env?: NodeJS.ProcessEnv
  home?: string
  platform?: NodeJS.Platform
  signal?: AbortSignal
  run?: typeof runAndroidCommand
}

export async function detectAndroidJava(options: JavaOptions = {}): Promise<AndroidJava | null> {
  const env = options.env ?? process.env
  const home = options.home ?? os.homedir()
  const platform = options.platform ?? process.platform
  const binary = platform === "win32" ? "java.exe" : "java"
  const candidates: { executable: string; source: AndroidJava["source"] }[] = []
  const addHome = (root: string | undefined, source: AndroidJava["source"]) => {
    if (root && path.isAbsolute(root)) candidates.push({ executable: path.join(root, "bin", binary), source })
  }
  addHome(env.JAVA_HOME?.replace(/^"|"$/g, ""), "java_home")

  if (platform === "win32") {
    for (const base of [
      path.join(env.ProgramFiles ?? "C:\\Program Files", "Android"),
      env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs"),
    ]) {
      if (!base) continue
      for (const name of ["Android Studio", "Android Studio Preview"]) {
        addHome(path.join(base, name, "jbr"), "android_studio")
      }
    }
  } else if (platform === "darwin") {
    for (const base of ["/Applications", path.join(home, "Applications")]) {
      for (const name of ["Android Studio.app", "Android Studio Preview.app"]) {
        addHome(path.join(base, name, "Contents", "jbr", "Contents", "Home"), "android_studio")
      }
    }
  } else {
    for (const base of ["/opt/android-studio", "/usr/local/android-studio", path.join(home, "android-studio")]) {
      addHome(path.join(base, "jbr"), "android_studio")
    }
  }

  for (const entry of (env.PATH ?? env.Path ?? "").split(platform === "win32" ? ";" : ":")) {
    const directory = entry.replace(/^"|"$/g, "")
    if (directory && path.isAbsolute(directory))
      candidates.push({ executable: path.join(directory, binary), source: "path" })
  }
  const seen = new Set<string>()
  for (const candidate of candidates) {
    options.signal?.throwIfAborted()
    const key = platform === "win32" ? candidate.executable.toLowerCase() : candidate.executable
    if (seen.has(key)) continue
    seen.add(key)
    if (
      !(await fs.stat(candidate.executable).then(
        (stat) => stat.isFile(),
        () => false,
      ))
    )
      continue
    try {
      const output = await (options.run ?? runAndroidCommand)(
        candidate.executable,
        ["-version"],
        androidChildEnvironment(env),
        options.signal,
        "",
        5000,
      )
      const version = Number(output.match(/\b(?:openjdk|java)\s+version\s+"(\d+)(?:[.\-"])/i)?.[1])
      if (Number.isSafeInteger(version) && version >= ANDROID_MINIMUM_JAVA_VERSION) {
        return { ...candidate, version }
      }
    } catch {
      options.signal?.throwIfAborted()
    }
  }
  return null
}

export function androidJavaStatus(java: AndroidJava | null): AndroidJavaStatus {
  return { available: java !== null, version: java?.version ?? null, minimumVersion: ANDROID_MINIMUM_JAVA_VERSION }
}
