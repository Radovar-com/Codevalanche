import { notFound } from "next/navigation"
import type { ReactNode } from "react"

import { isCodevalancheFeatureRemotelyDisabled } from "@/lib/desktop/codevalancheDesktopRemoteKillSwitch"

// Read per request: the signed feed can switch Quick Ask off while the app runs.
export const dynamic = "force-dynamic"

/**
 * W6-TRAY (item 22): with `globalQuickAsk` switched off by the signed feed the
 * shell no longer registers the shortcut or opens the box; this keeps the page
 * itself from existing too, so the build is what it was before Quick Ask.
 */
export default function CodevalancheQuickAskLayout({ children }: { readonly children: ReactNode }) {
  if (isCodevalancheFeatureRemotelyDisabled("globalQuickAsk")) notFound()
  return children
}
