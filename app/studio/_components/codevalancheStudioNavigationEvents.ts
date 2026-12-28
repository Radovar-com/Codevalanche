import type { CodevalancheOnboardingSlideId } from "@/lib/desktop/onboarding/codevalancheOnboardingSteps"

// Studio Settings and the setup guide exchange these browser events. Keep the
// names here so their publishers and listeners cannot drift apart.
export const CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT = "codevalanche-studio-open-settings"
export const CODEVALANCHE_STUDIO_CLOSE_SETTINGS_EVENT = "codevalanche-studio-close-settings"
export type CodevalancheStudioOpenSettingsDetail = { readonly section?: string }

/** /fast, sent to the composer's effort button: `detail.enabled` picks the primary faster speed or Standard. */
export const CODEVALANCHE_COMPOSER_FAST_COMMAND_EVENT = "codevalanche-composer-fast-command"

export const CODEVALANCHE_ONBOARDING_OPEN_EVENT = "codevalanche-studio-open-setup-guide"
export const CODEVALANCHE_STUDIO_OPEN_SETUP_GUIDE_EVENT = CODEVALANCHE_ONBOARDING_OPEN_EVENT
/** A named slide opens directly; returnToSettings restores Setup Guide after pausing. */
export type CodevalancheOnboardingOpenDetail = {
  readonly slideId?: CodevalancheOnboardingSlideId
  readonly returnToSettings?: boolean
}

export const CODEVALANCHE_ONBOARDING_WALK_STATE_EVENT = "codevalanche-studio-setup-walk-state"
/** Lets the sidebar hide its alternate entry while the walk is open. */
export type CodevalancheOnboardingWalkStateDetail = { readonly open: boolean }
