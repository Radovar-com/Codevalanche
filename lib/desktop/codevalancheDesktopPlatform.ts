import { codevalancheDesktopPathPolicy } from "./platform/paths.ts"
import { codevalancheDesktopCommandPolicy } from "./platform/commands.ts"
import { codevalancheDesktopProcessPolicy } from "./platform/process.ts"
import { codevalancheDesktopCliDiscoveryPolicy } from "./platform/cliDiscovery.ts"
import { codevalancheDesktopUpdatePlatform } from "./platform/updates.ts"
import { codevalancheDesktopTerminalPlatform } from "./platform/terminal.ts"
import { codevalancheDesktopFilesystemPolicy } from "./platform/filesystem.ts"
import { codevalancheDesktopNativeEnvironmentPolicy } from "./platform/nativeEnvironment.ts"

export type CodevalancheDesktopPlatform = ReturnType<typeof codevalancheDesktopPathPolicy> & {
  readonly secretCustody: "dpapi" | "keychain" | "secret_service" | "unsupported_platform"
  readonly commands: ReturnType<typeof codevalancheDesktopCommandPolicy>
  readonly process: ReturnType<typeof codevalancheDesktopProcessPolicy>
  readonly cliDiscovery: typeof codevalancheDesktopCliDiscoveryPolicy
  readonly updates: ReturnType<typeof codevalancheDesktopUpdatePlatform>
  readonly terminal: ReturnType<typeof codevalancheDesktopTerminalPlatform>
  readonly filesystem: ReturnType<typeof codevalancheDesktopFilesystemPolicy>
  readonly environment: ReturnType<typeof codevalancheDesktopNativeEnvironmentPolicy>
}

/** Platform policy only; filesystem access and OS commands stay in their adapters. */
export function codevalancheDesktopPlatform(platform: NodeJS.Platform = process.platform): CodevalancheDesktopPlatform {
  const pathPolicy = codevalancheDesktopPathPolicy(platform)
  return {
    ...pathPolicy,
    secretCustody: platform === "win32" ? "dpapi" : platform === "darwin" ? "keychain" : platform === "linux" ? "secret_service" : "unsupported_platform",
    commands: codevalancheDesktopCommandPolicy(platform, pathPolicy.paths),
    process: codevalancheDesktopProcessPolicy(platform),
    cliDiscovery: codevalancheDesktopCliDiscoveryPolicy,
    updates: codevalancheDesktopUpdatePlatform(platform),
    terminal: codevalancheDesktopTerminalPlatform(platform),
    filesystem: codevalancheDesktopFilesystemPolicy(platform),
    environment: codevalancheDesktopNativeEnvironmentPolicy(platform),
  }
}
