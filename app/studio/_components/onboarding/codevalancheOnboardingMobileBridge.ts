"use client"

/**
 * The read-only view of Codevalanche's mobile bridge that onboarding is allowed.
 *
 * WHY THIS FILE EXISTS RATHER THAN AN IMPORT. The pairing UI in Settings
 * (`CodevalancheDesktopMobileBridgeSection.tsx`) owns device management, scope
 * grants, writes toggles and revocation, and it is under concurrent edit by the
 * pairing lane. Onboarding needs three of its facts and one of its actions, so
 * it declares exactly those and reaches for the same `window.codevalancheDesktop`
 * capability the section reaches for — rather than importing a component it
 * would then be coupled to, or reimplementing pairing, which would be a second
 * pairing protocol.
 *
 * THE CAPABILITY GATE IS THE HONESTY GATE. `capabilities.mobileBridge !== true`
 * returns `null`, and `null` travels all the way to a step that says pairing is
 * not available on this build. Nothing downstream can turn a null bridge into a
 * QR code, because there is no code path from here that produces one.
 */

type CodevalancheOnboardingMobileBridgeState = {
  readonly ok?: boolean
  readonly status?: string
  readonly deviceCount?: number
  readonly error?: string
}

type CodevalancheOnboardingMobileBridgeDevice = {
  readonly deviceId: string
  readonly name: string
}

type CodevalancheOnboardingPairingResult = {
  readonly ok?: boolean
  readonly code?: string
  readonly expiresAt?: number
  readonly qrPayload?: string
  readonly error?: string
}

export type CodevalancheOnboardingMobileBridge = {
  getState(): Promise<CodevalancheOnboardingMobileBridgeState>
  openPairing(): Promise<CodevalancheOnboardingPairingResult>
  listDevices?(): Promise<{ readonly devices?: readonly CodevalancheOnboardingMobileBridgeDevice[] }>
}

type CodevalancheDesktopWindow = typeof window & {
  codevalancheDesktop?: {
    capabilities?: { mobileBridge?: unknown }
    mobileBridge?: Partial<CodevalancheOnboardingMobileBridge>
  }
}

export function readCodevalancheOnboardingMobileBridge(): CodevalancheOnboardingMobileBridge | null {
  if (typeof window === "undefined") return null
  const desktop = (window as CodevalancheDesktopWindow).codevalancheDesktop
  if (desktop?.capabilities?.mobileBridge !== true) return null
  // Both functions are required. A host that exposes the flag but not the API
  // is a broken host, and treating it as available would produce a pairing
  // button that throws when pressed.
  if (
    typeof desktop.mobileBridge?.getState !== "function"
    || typeof desktop.mobileBridge.openPairing !== "function"
  ) return null
  return desktop.mobileBridge as CodevalancheOnboardingMobileBridge
}
