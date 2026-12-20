/** Device sizes in points (Apple HIG); models Apple has not published reuse the closest shipped size. Safe-area values are preview approximations. */
export const IOS_DEVICE_PROFILES = [
  { id: "iphone-18-pro", name: "iPhone 18 Pro", width: 402, height: 874, top: 62, cutout: "island" },
  { id: "iphone-18-pro-max", name: "iPhone 18 Pro Max", width: 440, height: 956, top: 62, cutout: "island" },
  { id: "iphone-17e", name: "iPhone 17e", width: 390, height: 844, top: 47, cutout: "notch" },
  { id: "iphone-17", name: "iPhone 17", width: 402, height: 874, top: 62, cutout: "island" },
  { id: "iphone-17-pro", name: "iPhone 17 Pro", width: 402, height: 874, top: 62, cutout: "island" },
  { id: "iphone-17-pro-max", name: "iPhone 17 Pro Max", width: 440, height: 956, top: 62, cutout: "island" },
  { id: "iphone-air", name: "iPhone Air", width: 420, height: 912, top: 62, cutout: "island" },
  { id: "iphone-16", name: "iPhone 16", width: 393, height: 852, top: 62, cutout: "island" },
  { id: "iphone-16e", name: "iPhone 16e", width: 390, height: 844, top: 47, cutout: "notch" },
] as const

type IosDeviceSelection = { model: string; orientation: "portrait" | "landscape"; theme: "light" | "dark" }
export const DEFAULT_IOS_SELECTION: IosDeviceSelection = { model: "iphone-17", orientation: "portrait", theme: "light" }
export function iosDeviceProfile(model: string) {
  const profile = IOS_DEVICE_PROFILES.find(p => p.id === model)
  if (!profile) throw new Error("ios_model_invalid")
  return profile
}
export function iosViewport(model: string, orientation: IosDeviceSelection["orientation"]) {
  const p = iosDeviceProfile(model)
  return orientation === "portrait" ? { width: p.width, height: p.height } : { width: p.height, height: p.width }
}
export function iosContextOptions(selection: IosDeviceSelection) {
  return {
    viewport: iosViewport(selection.model, selection.orientation),
    deviceScaleFactor: 3, isMobile: true, hasTouch: true,
    colorScheme: selection.theme,
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1",
  }
}
export function canRunIosOnMac(devices: readonly { platform: string; paired: boolean; sameAccount: boolean; iosSimulator: boolean }[]) {
  return devices.some(d => d.platform === "darwin" && d.paired && d.sameAccount && d.iosSimulator)
}
export type IosPreviewAction = {
  action: "screenshot" | "tap" | "type" | "rotate" | "model" | "theme"
  x?: number; y?: number; text?: string; observationId?: string; model?: string; theme?: "light" | "dark"
}
export function validateIosAction(action: IosPreviewAction, size: { width: number; height: number }, observationId: string | null) {
  if (!["screenshot", "tap", "type", "rotate", "model", "theme"].includes(action.action)) throw new Error("ios_action_invalid")
  if ((action.action === "tap" || action.action === "type") && (!observationId || action.observationId !== observationId)) throw new Error("ios_observation_stale")
  if (action.action === "tap" && (!Number.isFinite(action.x) || !Number.isFinite(action.y) || action.x! < 0 || action.y! < 0 || action.x! >= size.width || action.y! >= size.height)) throw new Error("ios_coordinates_invalid")
  if (action.action === "type" && (typeof action.text !== "string" || action.text.length > 8000)) throw new Error("ios_text_invalid")
  if (action.action === "model") iosDeviceProfile(action.model ?? "")
  if (action.action === "theme" && action.theme !== "light" && action.theme !== "dark") throw new Error("ios_theme_invalid")
}

/** One rendered frame of the iOS preview, as the preview panel receives it. */
export type IosPreviewFrame = {
  observationId: string; image: string; width: number; height: number
  selection: IosDeviceSelection; capturedAt: number; agentActive?: boolean
}
