export const ANDROID_ERROR_CODES = [
  "sdk_missing",
  "acceleration",
  "space",
  "consent",
  "licence",
  "catalogue",
  "download",
  "checksum",
  "archive",
  "java",
  "busy",
  "boot",
  "crashed",
  "transport",
  "token",
  "ports",
  "permission",
  "input",
  "apk",
  "unavailable",
] as const
export type AndroidErrorCode = (typeof ANDROID_ERROR_CODES)[number]
export class AndroidDeviceError extends Error {
  readonly code: AndroidErrorCode
  constructor(code: AndroidErrorCode) {
    super(`android.${code}`)
    this.name = "AndroidDeviceError"
    this.code = code
  }
}
export type AndroidImage = { id: string; api: number; abi: string }
export type AndroidSdk = {
  root: string
  emulator: string
  adb: string
  avdManagerJar: string | null
  images: AndroidImage[]
}
type AndroidBinding = { workspaceId: string; conversationId: string }
type AndroidApprovalProof = { approvalId: string }
export type AndroidActionApprover = (action: AndroidAction, signal?: AbortSignal) => Promise<AndroidApprovalProof>
export type AndroidFrame = { width: number; height: number; dataBase64: string; sequence: number }
export type AndroidDeviceStatus = {
  phase: "idle" | "installing" | "starting" | "running" | "error"
  error?: AndroidErrorCode
  step?: "download" | "verify" | "extract" | "device"
  downloaded?: number
  total?: number
  sdkRoot?: string
  device?: string
  imageId?: string
  agentUsing?: boolean
  /** The folder is a native mobile project (Rust `project::is_mobile_project`). */
  mobileProject?: boolean
  /** How many times an agent used this conversation's device (`android_device`). */
  agentSeq?: number
}
const ANDROID_ACTIONS = [
  "screenshot",
  "tap",
  "swipe",
  "type",
  "key",
  "rotate",
  "install",
  "launch",
  "logs",
] as const
export type AndroidAction = {
  action: (typeof ANDROID_ACTIONS)[number]
  x?: number
  y?: number
  x2?: number
  y2?: number
  duration?: number
  text?: string
  key?: string
  apk?: string
  component?: string
  url?: string
}
export function validateAndroidAction(value: unknown): AndroidAction {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AndroidDeviceError("input")
  const input = value as AndroidAction
  const fields = ["action", "x", "y", "x2", "y2", "duration", "text", "key", "apk", "component", "url"]
  if (Object.keys(input).some((key) => !fields.includes(key)) || !ANDROID_ACTIONS.includes(input.action))
    throw new AndroidDeviceError("input")
  for (const key of ["x", "y", "x2", "y2", "duration"] as const)
    if (input[key] !== undefined && (!Number.isInteger(input[key]) || input[key]! < 0 || input[key]! > 100_000))
      throw new AndroidDeviceError("input")
  if (input.action === "tap" || input.action === "swipe")
    for (const key of input.action === "tap" ? (["x", "y"] as const) : (["x", "y", "x2", "y2"] as const))
      if (input[key] === undefined) throw new AndroidDeviceError("input")
  for (const key of ["text", "key", "apk", "component", "url"] as const)
    if (
      input[key] !== undefined &&
      (typeof input[key] !== "string" || input[key]!.includes("\0") || input[key]!.length > 4096)
    )
      throw new AndroidDeviceError("input")
  if (input.action === "type" && typeof input.text !== "string") throw new AndroidDeviceError("input")
  if (
    input.action === "key" &&
    !["Home", "GoBack", "Enter", "Backspace", "Tab", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(
      input.key ?? "",
    )
  )
    throw new AndroidDeviceError("input")
  if (
    input.action === "install" &&
    (!input.apk?.endsWith(".apk") || input.apk.startsWith("-") || input.apk.includes("\n"))
  )
    throw new AndroidDeviceError("apk")
  if (input.action === "launch" && !input.url && !/^[a-zA-Z][\w.]*\/[a-zA-Z_.][\w.]*$/.test(input.component ?? ""))
    throw new AndroidDeviceError("input")
  if (input.url) {
    let url: URL
    try {
      url = new URL(input.url)
    } catch {
      throw new AndroidDeviceError("input")
    }
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      /[\s'"`$;|&<>\\]/.test(input.url)
    )
      throw new AndroidDeviceError("input")
  }
  return input
}
