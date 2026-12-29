export type CodevalancheBrowserAction = Readonly<{
  /** `overlay`: the Studio's own drawing of the agent (tab 6); never a tool the model can call. */
  action: "list" | "open" | "navigate" | "history" | "snapshot" | "click" | "type" | "scroll" | "press" | "screenshot" | "overlay"
  tabId?: string
  snapshotId?: string
  ref?: string
  text?: string
  /** `open` and `navigate`: the http(s) address to show in the built-in browser. */
  url?: string
  /** `history`: back or forward; `scroll`: up, down, left or right (#165). */
  direction?: "back" | "forward" | "up" | "down" | "left" | "right"
  /** `scroll`: how far, in CSS pixels; absent, most of one screen. */
  amount?: number
  /** `press`: one of the safe keys the shell accepts. */
  key?: string
  /** Set by the consent broker from a native tab listing, never a model argument. */
  expectedUrl?: string
  /** `overlay` (tab 6): the rect a click or typing measured, the agent's name and colour, the app's reduced motion. */
  kind?: "click" | "type" | "frame"
  x?: number
  y?: number
  width?: number
  height?: number
  label?: string
  color?: string
  reducedMotion?: boolean
}>
export type CodevalancheBrowserToolResult = Readonly<{
  ok: boolean
  result?: Record<string, unknown>
  error?: string
  screenshot?: { mimeType: "image/png"; dataBase64: string }
}>
