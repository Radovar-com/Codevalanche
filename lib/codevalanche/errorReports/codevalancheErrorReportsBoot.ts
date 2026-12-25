import {
  configureCodevalancheErrorReports,
  detectCodevalancheErrorReportOs,
  flushCodevalancheErrorReports,
  installCodevalancheErrorReportHandlers,
  reconcileCodevalancheErrorReportsConsent,
} from "./codevalancheErrorReports.ts"
import { forgetDesktopAnalytics } from "../session/codevalancheDesktopAccountAnalytics.ts"

/**
 * Once per page: any usage-statistics "yes" left by an older build is withdrawn
 * ("Help improve the app" turns on error reports only, 23 Dec 2026), then the OS
 * label, the global script error handlers, and a send of anything waiting, again
 * whenever the computer comes back online. Mounted by the Studio layout after
 * the durable preferences mirror and before the page, so no usage event leaves
 * under an old consent.
 */
export function bootCodevalancheErrorReports(target: (Pick<Window, "addEventListener" | "removeEventListener">) | null = typeof window === "undefined" ? null : window): () => void {
  reconcileCodevalancheErrorReportsConsent(() => forgetDesktopAnalytics())
  void detectCodevalancheErrorReportOs().then((os) => configureCodevalancheErrorReports({ os }))
  const uninstall = installCodevalancheErrorReportHandlers(target)
  const online = () => { void flushCodevalancheErrorReports() }
  target?.addEventListener("online", online)
  void flushCodevalancheErrorReports()
  return () => {
    uninstall()
    target?.removeEventListener("online", online)
  }
}
