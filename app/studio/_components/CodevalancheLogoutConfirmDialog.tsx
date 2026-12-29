"use client"

import { useState } from "react"
import { CodevalancheStudioError } from "./codevalancheStudioErrors.ts"
import { CodevalancheAccountWorkNotice } from "@/app/studio/_components/CodevalancheAccountWorkNotice"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { useCodevalancheSession } from "@/lib/codevalanche/session/useCodevalancheSession.ts"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import { isAccountState } from "../../../lib/generated/contracts/account-state-view.ts"
import { readSignedOut } from "../../../lib/generated/contracts/session-display.ts"
import { codevalancheRoutePath } from "../../../lib/generated/contracts/workspace-routes/index.ts"

type CodevalancheDesktopSignOutBridge = {
  codevalancheDesktop?: {
    accountAuth?: {
      signOut: () => Promise<{ ok?: boolean; error?: string; state?: unknown }>
    }
  }
}

export function CodevalancheLogoutConfirmDialog(input: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t: studioT } = useCodevalancheStudioLocalization()
  const { session } = useCodevalancheSession()
  const [isLoggingOut, setIsLoggingOut] = useState(false)
  const [logoutError, setLogoutError] = useState<string | null>(null)

  async function handleConfirm() {
    if (isLoggingOut) return
    setIsLoggingOut(true)
    setLogoutError(null)
    try {
      const accountAuth = typeof window !== "undefined"
        ? (window as Window & CodevalancheDesktopSignOutBridge).codevalancheDesktop?.accountAuth
        : undefined

      if (accountAuth) {
        // On desktop the session is only half of what "log out" means: the
        // stored refresh credential and the controller state have to go too,
        // otherwise the next launch signs the user straight back in. Main owns
        // all three, so it performs the whole sign-out.
        const result = await accountAuth.signOut()
        if (!result?.ok) {
          throw new CodevalancheStudioError("desktop_sign_out_failed")
        }
        if (isAccountState(result.state) && result.state.errorCode === "sign_out_incomplete") {
          // Navigating now would show a signed-out screen while a credential or
          // server session is still alive. Say so instead.
          setLogoutError(studioT("studio.logout.incomplete"))
          setIsLoggingOut(false)
          return
        }
      } else {
        // Plain browser runtime: the cookie route is the whole session.
        const response = await requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche/auth/logout"), { method: "POST" })
        if (!response.ok) {
          throw new CodevalancheStudioError("logout_request_failed")
        }
        const answer = readSignedOut(await response.json())
        if (!answer?.ok) throw new CodevalancheStudioError("logout_request_failed")
        if (!answer.revoked) {
          setLogoutError(studioT("studio.logout.incomplete"))
          setIsLoggingOut(false)
          return
        }
      }
      // Full navigation so every session consumer resets and the
      // welcome screen is shown again.
      window.location.assign("/studio")
    } catch {
      setLogoutError(studioT("studio.logout.failed"))
      setIsLoggingOut(false)
    }
  }

  return (
    <ConfirmDialog
      open={input.open}
      onOpenChange={(open) => {
        if (!open) setLogoutError(null)
        input.onOpenChange(open)
      }}
      title={studioT("studio.logout.title")}
      description={studioT(session?.guestProjects ? "studio.logout.guestProjects" : "studio.logout.description")}
      confirmLabel={studioT("studio.core.logOut")}
      pendingLabel={studioT("studio.logout.pending")}
      isPending={isLoggingOut}
      error={logoutError}
      onConfirm={() => void handleConfirm()}
      testId="logout-confirm-dialog"
    >
      {input.open ? <CodevalancheAccountWorkNotice /> : null}
    </ConfirmDialog>
  )
}
