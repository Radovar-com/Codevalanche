"use client"

import { useEffect } from "react"

import { bootCodevalancheErrorReports } from "@/lib/codevalanche/errorReports/codevalancheErrorReportsBoot.ts"

/**
 * Opt-in error reports (8 Nov 2026): withdraws an old statistics consent, listens for
 * script errors and sends what waits. Does nothing that leaves the computer
 * unless Settings › Send feedback › "Help improve the app" is on.
 */
export function CodevalancheErrorReportsBoot() {
  useEffect(() => bootCodevalancheErrorReports(), [])
  return null
}
