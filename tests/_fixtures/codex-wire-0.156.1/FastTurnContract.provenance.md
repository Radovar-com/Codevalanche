# Public Fast turn contract

`TurnStartParams.json` is a byte-exact copy of the public native 0.156.1 capture at
`_qa/bughunt-20261001/L0/protocol/schema-stable/v2/TurnStartParams.json`.
SHA-256: `2dfcf68705896fadc344ccfeb2e9fe5a6bcbbb8b9a90cf449ce232b636daf05a`.
The independently generated `ts-stable/v2/TurnStartParams.ts` agrees:
`serviceTierForTurn` applies only to a newly started turn; `serviceTier` persists
for subsequent turns. The API spelling `service_tier` is absent.

`FastServiceTierMetadata.json` projects only public fields from the
`gpt-6-astra` row in `L0/protocol/bundled-models.json`, converting its
`additional_speed_tiers` / `service_tiers` spellings to their app-server
`additionalSpeedTiers` / `serviceTiers` equivalents. The speed label is `Fast`;
the native tier ID is `priority`. No account, token or profile data is captured.

The helper `tests/_helpers/codexTurnFastContract.mts` checks these independent
fixtures before any expected-value retargeting. Recorded older model/list
tests still assert their original models, efforts, descriptions and tier IDs;
their adapter expectations use the current pinned writer's per-turn field.
The mounted effort-restriction fixture remains synthetic: the public metadata
does not establish that 0.156.1 advertises effort restrictions.
