/**
 * Codevalanche Desktop — the companion preference.
 *
 * ONE BLOCK, APP LEVEL, NOT PER WORKSPACE. Which creature stands on the
 * composer is a fact about the person, not about the project they happen to
 * have open; a pet that changed when you switched projects would read as a bug
 * every single time. So it lives beside `power` and `computerUse` in
 * `settings.json`, written through the same validated, atomic PUT.
 *
 * NORMALIZATION IS FAIL-SOFT AND TOTAL. Nothing in this block is worth refusing
 * a settings file over — the worst case is a user who re-picks a pet — so every
 * malformed value falls back to a default and the file survives. The imported
 * sprite is the one field that carries real bytes, and it is bounded and
 * shape-checked at the door in `companionCustomSprite.ts`; a sheet that fails
 * those checks is dropped and the rest of the preference is kept.
 */

import {
  normalizeCompanionCustomSprite,
} from "../../companion/companionCustomSprite.ts"
import {
  COMPANION_CUSTOM_PET_ID,
  COMPANION_DEFAULT_PET_ID,
  findCompanionPet,
} from "../../companion/companionPetCatalog.ts"
import {
  createDefaultCompanionPetPosition,
  normalizeCompanionPetPosition,
  type CompanionPetPosition,
} from "../../companion/companionPetPosition.ts"
import {
  normalizeCompanionScores,
  type CompanionScoreRecord,
} from "../../companion/companionScores.ts"

export type CodevalancheDesktopCompanionSettings = {
  /** Whether the companion stands on the composer at all. */
  readonly enabled: boolean
  /** Catalog id, or "custom" when an imported sprite sheet is in use. */
  readonly petId: string
  /** Off by default. Synthesized with the Web Audio API; no binary assets. */
  readonly sounds: boolean
  /** `data:image/png;base64,...` sprite sheet, or null. */
  readonly customSprite: string | null
  /** Wins, streaks and best rounds, keyed by (pet, game). */
  readonly scores: readonly CompanionScoreRecord[]
  /**
   * Where the pet stands. `composer-edge` is the original placement; a `free`
   * anchor is a fraction of the window, so it survives a resize and a restart.
   * See `lib/companion/companionPetPosition.ts` for why it is not pixels.
   */
  readonly position: CompanionPetPosition
}

/**
 * On, with the original Crownling, silent.
 *
 * ENABLED BY DEFAULT is a deliberate product choice, not an oversight: a
 * companion nobody ever sees is not a companion. It is decorative, it is
 * `aria-hidden`, it holds still under `prefers-reduced-motion`, and it is one
 * switch away in Settings > Companion. SOUNDS OFF by default is the opposite
 * kind of choice: noise from an app the user did not ask to make noise is never
 * a default.
 */
export function createDefaultCodevalancheDesktopCompanionSettings(): CodevalancheDesktopCompanionSettings {
  return {
    enabled: true,
    petId: COMPANION_DEFAULT_PET_ID,
    sounds: false,
    customSprite: null,
    scores: [],
    // The pre-drag placement, so an install that never touches this setting
    // looks exactly like the one it upgraded from.
    position: createDefaultCompanionPetPosition(),
  }
}

function normalizePetId(value: unknown, hasCustomSprite: boolean): string {
  if (typeof value !== "string") return COMPANION_DEFAULT_PET_ID
  const petId = value.trim()
  if (petId === COMPANION_CUSTOM_PET_ID) {
    return hasCustomSprite ? COMPANION_CUSTOM_PET_ID : COMPANION_DEFAULT_PET_ID
  }
  return findCompanionPet(petId) ? petId : COMPANION_DEFAULT_PET_ID
}

export function normalizeCodevalancheDesktopCompanionSettings(
  input: unknown,
): CodevalancheDesktopCompanionSettings {
  const defaults = createDefaultCodevalancheDesktopCompanionSettings()
  if (!input || typeof input !== "object" || Array.isArray(input)) return defaults
  const raw = input as Record<string, unknown>
  const customSprite = normalizeCompanionCustomSprite(raw.customSprite)
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : defaults.enabled,
    petId: normalizePetId(raw.petId, customSprite !== null),
    // `=== true` rather than truthiness: a legacy `"yes"` is not consent to make
    // sound. The safe value is also the default, so a bad value costs a re-pick.
    sounds: raw.sounds === true,
    customSprite,
    scores: normalizeCompanionScores(raw.scores),
    position: normalizeCompanionPetPosition(raw.position),
  }
}
