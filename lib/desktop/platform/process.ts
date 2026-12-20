export function codevalancheDesktopProcessPolicy(platform: NodeJS.Platform) {
  const minimumPid = platform === "win32" ? 1 : 2
  const isSignalTarget = (pid: number): boolean => Number.isSafeInteger(pid) && pid >= minimumPid && pid <= 2_147_483_647
  return {
    treeTermination: platform === "win32" ? "windows_taskkill" as const : "posix_process_group" as const,
    forceSignal: "SIGKILL" as const,
    isSignalTarget,
    signalTarget: (pid: number): number => {
      if (!isSignalTarget(pid)) throw new RangeError("invalid_process_id")
      return platform === "win32" ? pid : -pid
    },
  }
}
