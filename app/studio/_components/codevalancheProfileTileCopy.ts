import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"

/**
 * The words a person reads on a Profile tile. `CODEVALANCHE_PROFILE_TILES`
 * keeps its English label and help as data (tests and the owner ruling on
 * "Tokens used" read them); what is painted comes from the Studio bundle, so
 * the tile speaks the reader's language.
 */
const CODEVALANCHE_PROFILE_TILE_COPY_KEYS = {
  totalRuns: { label: "studio.profile.tile.runs", help: "studio.profile.tile.runsHelp" },
  totalTokens: { label: "studio.profile.tile.tokens", help: "studio.profile.tile.tokensHelp" },
  activeDays: { label: "studio.profile.tile.activeDays", help: "studio.profile.tile.activeDaysHelp" },
  currentStreak: { label: "studio.profile.currentStreak", help: "studio.profile.tile.currentStreakHelp" },
  longestStreak: { label: "studio.profile.longestStreak", help: "studio.profile.tile.longestStreakHelp" },
  firstActivity: { label: "studio.profile.tile.firstActivity", help: "studio.profile.tile.firstActivityHelp" },
  lastActivity: { label: "studio.profile.tile.lastActivity", help: "studio.profile.tile.lastActivityHelp" },
} as const

export function localizeCodevalancheProfileTileSpec<
  Spec extends { readonly id: keyof typeof CODEVALANCHE_PROFILE_TILE_COPY_KEYS; readonly label: string; readonly help: string },
>(spec: Spec): Spec {
  const keys = CODEVALANCHE_PROFILE_TILE_COPY_KEYS[spec.id]
  return { ...spec, label: studioT(keys.label), help: studioT(keys.help) }
}
