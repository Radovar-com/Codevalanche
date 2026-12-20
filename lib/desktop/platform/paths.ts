import path from "node:path"

export const CODEVALANCHE_DESKTOP_MACOS_USER_DATA_ROOT_NAME = "Codevalanche Desktop"
export const CODEVALANCHE_DESKTOP_POSIX_USER_DATA_ROOT_NAME = ".creator-desktop"

export function codevalancheDesktopPathPolicy(platform: NodeJS.Platform) {
  const paths = platform === "win32" ? path.win32 : path.posix
  return {
    paths,
    executableName: (name: string): string => platform === "win32" ? `${name}.exe` : name,
    userDataRoot: (input: {
      readonly home: string
      readonly windowsHomeRoot: (home: string) => string
    }): string => {
      // Each store keeps its historical Windows fallback and locator precedence.
      if (platform === "win32") return input.windowsHomeRoot(input.home)
      return platform === "darwin"
        ? paths.join(input.home, "Library", "Application Support", CODEVALANCHE_DESKTOP_MACOS_USER_DATA_ROOT_NAME)
        : paths.join(input.home, CODEVALANCHE_DESKTOP_POSIX_USER_DATA_ROOT_NAME)
    },
  }
}
