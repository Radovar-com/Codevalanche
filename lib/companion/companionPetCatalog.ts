/**
 * Codevalanche Companion — who you can pick, and what they say.
 *
 * NAMES ARE NOT TRANSLATED, PERSONALITIES ARE. A pet's name is a proper noun,
 * the same way a model id or a provider label is a proper noun in this product:
 * translating "Crownling" into seventeen languages would give seventeen
 * different creatures. The one-line personality IS prose, so it goes through the
 * Studio locale keys like every other sentence the user reads.
 *
 * THE CUSTOM PET IS A REAL MEMBER OF THE LIST, not a special case bolted on
 * beside it. It has an id, a slot in the gallery and the same settings field as
 * everybody else; the only difference is that its pixels come from a PNG the
 * user imported rather than from `companionPetSprites.ts`.
 */

import { COMPANION_PET_SPRITES } from "./companionPetSprites.ts"

/** The id reserved for a sprite sheet the user imported. */
export const COMPANION_CUSTOM_PET_ID = "custom"

export type CompanionPetEntry = {
  readonly id: string
  /** Proper noun. Never localized; see the file header. */
  readonly name: string
  /** Studio locale key holding the one-line personality. */
  readonly personalityKey: string
  /** Card accent in the gallery. Picked from the sprite's own body colour. */
  readonly accent: string
}

export const COMPANION_PET_CATALOG: readonly CompanionPetEntry[] = [
  { id: "crownling", name: "Ninja", personalityKey: "studio.companion.personality.crownling", accent: "#7de0ce" },
  { id: "drip", name: "Parcel", personalityKey: "studio.companion.personality.drip", accent: "#bc86cf" },
  { id: "ember", name: "Vesper", personalityKey: "studio.companion.personality.ember", accent: "#ae829f" },
  { id: "hoot", name: "Twill", personalityKey: "studio.companion.personality.hoot", accent: "#dfa28a" },
  { id: "boulder", name: "Rivet", personalityKey: "studio.companion.personality.boulder", accent: "#f47c62" },
  { id: "sprout", name: "Fold", personalityKey: "studio.companion.personality.sprout", accent: "#95d8b6" },
  { id: "stackbot", name: "Stackbot", personalityKey: "studio.companion.personality.stackbot", accent: "#8892a6" },
  { id: "gremlin", name: "Gremlin", personalityKey: "studio.companion.personality.gremlin", accent: "#1e5fbf" },
  { id: "nullghost", name: "Nullghost", personalityKey: "studio.companion.personality.nullghost", accent: "#c9c9dd" },
]

export const COMPANION_DEFAULT_PET_ID = "crownling"

export function findCompanionPet(petId: string): CompanionPetEntry | null {
  return COMPANION_PET_CATALOG.find((entry) => entry.id === petId) ?? null
}

/**
 * The pet actually shown for a stored preference.
 *
 * A settings file naming a pet this build no longer ships (a downgrade, a hand
 * edit, a future pet) resolves to the default rather than to an empty box. The
 * custom id survives only when a sheet was actually imported, so removing the
 * sheet cannot leave the composer with an invisible companion.
 */
export function resolveCompanionPetId(input: {
  readonly petId: string
  readonly hasCustomSprite: boolean
}): string {
  if (input.petId === COMPANION_CUSTOM_PET_ID) {
    return input.hasCustomSprite ? COMPANION_CUSTOM_PET_ID : COMPANION_DEFAULT_PET_ID
  }
  return findCompanionPet(input.petId) ? input.petId : COMPANION_DEFAULT_PET_ID
}

/**
 * Every catalog entry has art, and every drawing has a catalog entry.
 *
 * The defect this rules out is a gallery card that animates a blank 16x16 grid
 * because a pet was named in one file and drawn in the other.
 */
export function listCompanionCatalogGaps(): readonly string[] {
  const gaps: string[] = []
  for (const entry of COMPANION_PET_CATALOG) {
    if (!COMPANION_PET_SPRITES[entry.id]) gaps.push(`${entry.id} is in the catalog but has no sprite`)
  }
  for (const id of Object.keys(COMPANION_PET_SPRITES)) {
    if (!COMPANION_PET_CATALOG.some((entry) => entry.id === id)) gaps.push(`${id} has a sprite but is not in the catalog`)
  }
  return gaps
}
