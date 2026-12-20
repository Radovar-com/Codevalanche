import {
  configureCodevalancheErrorReports,
  detectCodevalancheErrorReportOs,
  flushCodevalancheErrorReports,
  installCodevalancheErrorReportHandlers,
  reconcileCodevalancheErrorReportsConsent,
} from "./codevalancheErrorReports.ts"
import { readDesktopAnalyticsConsent, setDesktopAnalyticsConsent } from "../session/codevalancheDesktopAccountAnalytics.ts"

/**
 * Once per page: the consent reconcile (an "on" given under the old "Share
 * usage analytics" wording is withdrawn, so the switch shows off until the
 * person turns it on under the new one), the OS label, the global script
 * error handlers, and a send of anything waiting, again whenever the
 * computer comes back online. Mounted by the Studio layout after the durable
 * preferences mirror and before the page, so no usage event leaves under the
 * old consent.
 */
export function bootCodevalancheErrorReports(target: (Pick<Window, "addEventListener" | "removeEventListener">) | null = typeof window === "undefined" ? null : window): () => void {
  reconcileCodevalancheErrorReportsConsent({
    read: () => readDesktopAnalyticsConsent(),
    withdraw: () => setDesktopAnalyticsConsent(false),
  })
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
