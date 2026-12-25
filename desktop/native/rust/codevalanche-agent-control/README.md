# Shared native agent control policies

Additive FN-3b library, with no provider process, route, Projects, connection,
account, application-profile or FN-3a changes. Existing TypeScript remains the
production caller. All control records retain its field names and values.

## Public boundaries

* `queue::reduce(document, intent, QueuePorts)` ports the incumbent queue intent
  reducer, including enqueue/edit/reorder, claim/start/renew/rebind, settlement,
  pause/retry, queued Steer reservation/settlement, clear, explicit cancellation
  and legacy import. `QueuePorts` supplies time, generated row/generation IDs,
  already-computed payload hashes and authoritative run/recovery evidence.
  Multi-row legacy imports supply one `import_allocations` entry per payload.
* `queue::select_batch` selects at most three distinct scopes in UTF-16 order,
  rotating after the persisted cursor. It does not run jobs. The caller starts
  selected executions concurrently, handles answerable handoff and joins them.
* `queue::release_orphaned_pause`, `release_expired_claims` and
  `classify_run_status` preserve the read/settlement policies: only unstarted,
  unrecoverable claims expire; a stopped/failed/interrupted run consumes its
  own row and pauses follow-ups; an orphaned pause ends with its protected rows.
* `steer::ReceiptAuthority<P>` uses the **required** `ReceiptPersistence` port.
  Its transaction must hold a per-run lock, authenticate the loaded envelope
  and path, then atomically flush any `commit` before returning `output`.
  `claim` never expires a dispatching record into a fresh native attempt.
  Accepted reads and retries re-commit before acknowledging acceptance.
  Capacity, attempt identity, exact body, scope, hash, phase and projection are
  checked. `DeliveryPorts` supplies server authorization, native transport,
  journal projection and optional trusted native evidence. `deliver` and
  `reconcile` follow the incumbent service's refusal/unknown/accepted rules.
* `questions::{valid_definition, valid_answers, normalize, follow_up,
  answer_text}` preserve request identities, question order, choice labels,
  cardinalities, UTF-16 limits and exact deferred answer text. The existing
  deferred rendering contract differs from live-card answer validation; the
  two functions deliberately preserve that distinction.
* `questions::LiveQuestions` owns process-local, one-shot waiters. A missing
  waiter after restart selects the existing deferred path. Registration returns
  the requested payload; delivery returns cloned answers; signal withdrawal
  returns a cancellation payload only for the matching waiting card. Callers
  use `register_with_journal` to append the request before installing a waiter
  (a failed append leaves no waiter), append cancellation records and settle
  their own channels/futures. `register` is the lower-level in-memory variant.
* `stop::{AnsweredAtStop, AnsweredRuns, AbortFollower}` snapshots the provider's
  own completed-answer fact synchronously at abort. Pre-aborted registrations
  and later answers cannot become answered Stops. The shared owner can keep
  one `AnsweredRuns` registry (64 refreshed identities) behind its own lock.

`canonical_json`, `steer::{run_key,intent_key,body_hash}` use the TS UTF-16 key
ordering and SHA-256 body encoding for the string-valued steer wire records.
Generic JSON number encoding follows serde_json; this is not a replacement
for the app's arbitrary-number persisted-JSON canonicalizer.

## Deliberately external responsibilities

This is the common policy layer, not a second queue or receipt filesystem
authority. Queue payload parsing (attachments, materials, captured permissions,
model references, schema/size/scope), ledger CAS, logical idempotency fingerprints,
applied-request retirement, sequence publication, authentication, deleted/draft
conversation routing, journal proof and file migration stay with the existing
ledger/host. The caller must pass **validated** records and resolved evidence;
unknown evidence is never upgraded to terminal proof.

The production receipt filesystem/signature implementation is not ported or
wired here. The persistence trait states the durability/locking obligations;
the example's JSON snapshot port is only a deterministic test simulator.
Timestamp inputs at this native boundary are RFC3339 (the host's normal ISO
timestamps); permissive legacy `Date.parse` spellings are not supported.

## Verification and replay

The integration tests pin Stop preservation, ownership refusals, question
identity and one-shot delivery, exact steer body hashes, and post-publication
commit failures. The differential test that compared synthetic inputs from
`tests/fixtures/fn3b-control/replays.json` against the TypeScript reducer was
retired with the Node agent routes; the replays remain as fixtures. No real
sessions or application profiles are used.

From the repository root in PowerShell, check at least 8 GiB free before every
Cargo build, and use the external target:

```powershell
$env:CARGO_TARGET_DIR = 'C:\Users\dev\Desktop\SampleApp\_cargo-target-fn-b'
if ((Get-PSDrive C).Free -lt 8GB) { throw 'C free below 8GiB' }
cargo +1.100.1 test --locked --offline --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-agent-control
if ((Get-PSDrive C).Free -lt 8GB) { throw 'C free below 8GiB' }
cargo +1.100.1 build --locked --offline --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-agent-control --example replay
```

The `replay` example reads one operation or an array from stdin and returns
JSON. For example:

```json
{"op":"queue_batch","keys":["d","a","c","e","b"],"afterKey":"c"}
```

```json
{"ok":true,"selected":["d","e","a"],"lastKey":"a"}
```

Initial RED evidence: the six integration contract tests failed against the
empty implementation (`Null` versus the required decisions). Additional RED
replays caught missing expiry/status/service support, missing legacy import,
and omitted lost-commit simulation before each corresponding addition. GREEN
evidence is the subsequent full crate test and differential commands.
