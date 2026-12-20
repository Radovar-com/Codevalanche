import { translateCodevalancheSettings as settingsT } from "../../../../lib/localization/codevalancheSettingsLocalization.ts"
import { throwIfCodevalancheDesktopAuthOperationAborted } from "./codevalancheDesktopAuthOperation.ts"
import { CODEVALANCHE_SETTINGS_ERROR_CODE, CodevalancheSettingsError } from "./codevalancheSettingsErrors.ts"

export type CodevalancheDesktopClaudeAuthSnapshot = {
  ok: boolean
  installed: boolean
  signedIn: boolean
  credentialPresent?: boolean
  verificationState?: "missing" | "unverified" | "verified" | "invalid"
  executable: string | null
  version: string | null
  accountRef?: string | null
  connectionId?: string | null
  plan?: string | null
  /** N33 (F1): the sign-in check has no answer yet; "checking", never "Sign in". */
  verificationPending?: boolean
  message?: string
}

export async function switchCodevalancheDesktopClaudeAccount(input: {
  signal?: AbortSignal
  setSubscriptionEnabled: (enabled: boolean) => Promise<void>
  requestAuthAction: (action: "login" | "logout") => Promise<CodevalancheDesktopClaudeAuthSnapshot>
  pollUntilSignedIn: (
    initial: CodevalancheDesktopClaudeAuthSnapshot,
  ) => Promise<CodevalancheDesktopClaudeAuthSnapshot>
}): Promise<CodevalancheDesktopClaudeAuthSnapshot> {
  // Revoke Codevalanche execution before touching the account session. A failed
  // switch therefore cannot leave the old account silently runnable.
  throwIfCodevalancheDesktopAuthOperationAborted(input.signal)
  await input.setSubscriptionEnabled(false)
  throwIfCodevalancheDesktopAuthOperationAborted(input.signal)
  const signedOut = await input.requestAuthAction("logout")
  throwIfCodevalancheDesktopAuthOperationAborted(input.signal)
  if (!signedOut.ok || signedOut.signedIn) {
    throw new CodevalancheSettingsError(
      CODEVALANCHE_SETTINGS_ERROR_CODE.claudeSwitchSignOutUnverified,
      settingsT("settings.providers.claudeSwitch.signOutUnverified"),
    )
  }

  const loginStarted = await input.requestAuthAction("login")
  throwIfCodevalancheDesktopAuthOperationAborted(input.signal)
  if (!loginStarted.ok) {
    throw new CodevalancheSettingsError(
      CODEVALANCHE_SETTINGS_ERROR_CODE.claudeSwitchSignInFailed,
      loginStarted.message || settingsT("settings.providers.claudeSwitch.startSignInFailed"),
    )
  }
  // Always perform a fresh post-login observation. In particular, never accept
  // an immediate signedIn:true response that could still describe the old session.
  const verified = await input.pollUntilSignedIn(loginStarted)
  throwIfCodevalancheDesktopAuthOperationAborted(input.signal)
  if (!verified.ok || !verified.signedIn) {
    throw new CodevalancheSettingsError(
      CODEVALANCHE_SETTINGS_ERROR_CODE.claudeSwitchPending,
      settingsT("settings.providers.claudeSwitch.pending"),
    )
  }
  await input.setSubscriptionEnabled(true)
  throwIfCodevalancheDesktopAuthOperationAborted(input.signal)
  return verified
}
