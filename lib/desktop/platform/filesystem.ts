import path from "node:path"

export function codevalancheDesktopFilesystemPolicy(platform: NodeJS.Platform) {
  return {
    privateDirectoryHardening: platform === "win32" ? "windows_acl" as const : "posix_mode" as const,
    canonicalExecutableStrategy: platform === "win32" ? "windows_no_links" as const : "posix_realpath" as const,
    checkExecutablePermissions: platform !== "win32",
    syncDirectories: platform !== "win32",
    sameCanonicalExecutablePath(left: string, right: string): boolean {
      const normalizedLeft = path.resolve(left).replace(/\\/g, "/")
      const normalizedRight = path.resolve(right).replace(/\\/g, "/")
      return platform === "win32"
        ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
        : normalizedLeft === normalizedRight
    },
  }
}
