import path from "node:path"

const releaseExecutable = (name: string) => path.resolve("desktop", "native", "rust", "target", "release", name + (process.platform === "win32" ? ".exe" : ""))

export const astra117SupervisorExecutable = () => process.env.CODEVALANCHE_DESKTOP_PROCESS_SUPERVISOR_RUST_EXE || releaseExecutable("codevalanche-process-supervisor")
export const astra117NativeHostExecutable = () => process.env.CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH || releaseExecutable("codevalanche-native-host")
