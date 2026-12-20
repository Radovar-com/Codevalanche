/**
 * Studio routes that are whole windows of their own and must not be wrapped in
 * the Studio chrome.
 *
 * S4 (N2 release readiness, 13 Oct 2026): the Computer Use mini-window is a
 * 440×320 always-on-top webview (`commands/authorities/computer_use.rs`) that
 * shows one screenshot and a Stop button. Under `app/studio/layout.tsx` it was
 * mounting the full web chrome around that: the generic header and navigation,
 * the notification bell, an update button with its own update poll, the
 * onboarding gate and the quit gate. None of it fits, and the update poll and
 * the onboarding read were real work done in a window nobody asked them in.
 */
export const CODEVALANCHE_STUDIO_COMPUTER_USE_PIP_ROUTE = "/studio/computer-use-pip"
/**
 * W6-TRAY (item 22): the Quick Ask box, a 680×172 always-on-top window the
 * desktop shell opens on its global shortcut. One text field; the Studio
 * chrome around it would be the same misfit as around the mini-window.
 */
const CODEVALANCHE_STUDIO_QUICK_ASK_ROUTE = "/studio/quick-ask"
/**
 * CU-PRESENCE-26n: the light along the screen's edges and the Stop pill while
 * an agent controls the computer. Transparent windows over the desktop.
 */
const CODEVALANCHE_STUDIO_COMPUTER_USE_GLOW_ROUTE = "/studio/computer-use-glow"
const CODEVALANCHE_STUDIO_COMPUTER_USE_BAR_ROUTE = "/studio/computer-use-bar"

const CODEVALANCHE_STUDIO_BARE_WINDOW_ROUTES: ReadonlySet<string> = new Set([
  CODEVALANCHE_STUDIO_COMPUTER_USE_PIP_ROUTE,
  CODEVALANCHE_STUDIO_QUICK_ASK_ROUTE,
  CODEVALANCHE_STUDIO_COMPUTER_USE_GLOW_ROUTE,
  CODEVALANCHE_STUDIO_COMPUTER_USE_BAR_ROUTE,
])

export function isCodevalancheStudioBareWindowRoute(pathname: string | null | undefined): boolean {
  if (typeof pathname !== "string") return false
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/u, "") : pathname
  return CODEVALANCHE_STUDIO_BARE_WINDOW_ROUTES.has(normalized)
}
