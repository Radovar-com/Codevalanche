import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

// Public, independently captured 0.179.0 schema and 0.156.1 model metadata from L0. See ../_fixtures/codex-wire-0.179.0/FastTurnContract.provenance.md.
// This turn-only field is distinct from the persistent serviceTier override.
const schema = JSON.parse(readFileSync(new URL("../_fixtures/codex-wire-0.179.0/TurnStartParams.json", import.meta.url), "utf8"))
export const CODEX_CAPTURED_FAST_METADATA = JSON.parse(readFileSync(new URL("../_fixtures/codex-wire-0.156.1/FastServiceTierMetadata.json", import.meta.url), "utf8"))
assert.equal(schema.title, "TurnStartParams")
assert.deepEqual(schema.properties.serviceTierForTurn.type, ["string", "null"])
assert.match(schema.properties.serviceTierForTurn.description, /only when this request starts a new turn/u)
assert.match(schema.properties.serviceTierForTurn.description, /Does not change the thread's tier/u)
assert.match(schema.properties.serviceTier.description, /this turn and subsequent turns/u)
assert.equal(Object.hasOwn(schema.properties, "service_tier"), false)
assert.deepEqual(CODEX_CAPTURED_FAST_METADATA.additionalSpeedTiers, ["fast"])
const fastTier = CODEX_CAPTURED_FAST_METADATA.serviceTiers.find((tier: { name: string }) => tier.name === "Fast")
assert.equal(fastTier?.id, "priority", "Fast is a speed label; priority is the native wire tier id")
export const CODEX_TURN_FAST_PARAMETER = Object.freeze({ name: "serviceTierForTurn", value: fastTier.id as string })
