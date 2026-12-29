import type { DesktopHostArgs } from "../../../lib/generated/contracts/desktop-host/index.ts"
import { isConnectedBrowserReply, type ConnectedBrowserReply } from "../../../lib/generated/contracts/studio-decision-replies.ts"

type ConnectedBrowserControl = (input: DesktopHostArgs<"real_browser_control">["request"]) => Promise<ConnectedBrowserReply>

/** The screen answers every failed call with its own sentence; the code is for whoever reads the log. */
class UnreadableReply extends Error {
  readonly code = "connected_browser_reply_unreadable"
  constructor() {
    super("The desktop answered the connected browser in a shape this screen cannot read.")
    this.name = "UnreadableReply"
  }
}

const host = () => typeof window === "undefined" ? undefined
  : (window as unknown as { codevalancheDesktop?: { realBrowserControl?: (...input: Parameters<ConnectedBrowserControl>) => Promise<unknown> } }).codevalancheDesktop

const control: ConnectedBrowserControl = async input => {
  const reply = await host()?.realBrowserControl?.(input)
  if (!isConnectedBrowserReply(reply)) throw new UnreadableReply()
  return reply
}

/** The same function on every call, so an effect that depends on it does not restart. */
export function connectedBrowserControl(): ConnectedBrowserControl | undefined {
  return host()?.realBrowserControl ? control : undefined
}
