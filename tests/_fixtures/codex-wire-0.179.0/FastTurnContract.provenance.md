# Public Fast turn contract

`TurnStartParams.json` is what the public 0.179.0 `codex app-server
generate-json-schema` writes as `v2/TurnStartParams.json`.
SHA-256: `606203c364ec1d37c2327a2109713bb581db2320ab7c862f870d765a57e54b0f`.
`serviceTierForTurn` applies only to a newly started turn; `serviceTier` persists
for subsequent turns. The API spelling `service_tier` is absent.

`../codex-wire-0.156.1/FastServiceTierMetadata.json` projects only public fields from the
`gpt-6-astra` row in `L0/protocol/bundled-models.json`, converting its
`additional_speed_tiers` / `service_tiers` spellings to their app-server
`additionalSpeedTiers` / `serviceTiers` equivalents. The speed label is `Fast`;
the native tier ID is `priority`. No account, token or profile data is captured.

The helper `tests/_helpers/codexTurnFastContract.mts` checks these independent
fixtures before any expected-value retargeting. Recorded older model/list
tests still assert their original models, efforts, descriptions and tier IDs;
their adapter expectations use the current pinned writer's per-turn field.
The mounted effort-restriction fixture remains synthetic: the public metadata
does not establish that Codex advertises effort restrictions.
