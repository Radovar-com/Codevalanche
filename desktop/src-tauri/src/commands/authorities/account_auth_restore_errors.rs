//! Which boot-restore failures another try can clear.
use super::{TIMEOUT, UNAVAILABLE};

/// The restore failures that a second attempt can plausibly clear, and nothing
/// else.
///
/// EVERY OTHER CODE FAILS FAST. The loop used to retry any `Err`, so a boot
/// that met a client/protocol refusal spent 67 s and 75 s asking three times
/// for the same answer (owner's `main.log`, 2026-09-09T07:38:14Z and
/// 10:58:52Z, both `{"attempts":3,"error":"exchange_invalid"}`). The sidecar
/// already separates the two classes — `network_error` / `idp_unavailable` at
/// `lib/desktop/runtime-shared/account-auth.cjs:797` and `:818` against
/// `exchange_invalid` at `:823` — and the Rust broker adds `sidecar_unreachable`
/// for a transport failure or timeout against a sidecar that is not up yet.
///
/// The list is an ALLOW-LIST on purpose. An unrecognised code is treated as
/// permanent, which costs a boot that could have recovered one retry and gains
/// every boot a typed failure frame the renderer can act on instead of a
/// silent Guest; `invalid_grant`, `offline_snapshot_invalid` and
/// `credential_store_unavailable` are all in that class and none of them is
/// fixed by waiting 20 s.
///
/// `account_store_unavailable` and `credential_store_unavailable` joined the
/// list when the boot restore stopped reporting a store it could not read as
/// "no account on this machine" (see `restore_session`). Both describe a vault
/// that did not answer THIS TIME — the credential authority is a child process
/// launched into a boot that Defender is still walking — and neither says
/// anything about the credential itself, which is exactly the shape a second
/// attempt clears.
const TRANSIENT_RESTORE_ERRORS: &[&str] = &[
    // The account admission endpoint reports this with HTTP 503. It says
    // nothing about credential validity; preserve the bounded offline session.
    "account_status_unavailable",
    "sidecar_unreachable",
    "network_error",
    "idp_unavailable",
    // A cold refresh can lose connectivity before it reaches the token endpoint.
    // Invalid metadata and issuer mismatches still fail closed.
    "discovery_unavailable",
    "account_store_unavailable",
    "credential_store_unavailable",
    // The vault is there and this read was refused: a file held by another
    // program, or a Linux keyring that is not unlocked yet.
    "token_store_read_failed",
    // The vault's own process did not start or did not answer in time, which a
    // slow boot makes likely. It says nothing about the saved sign-in.
    TIMEOUT,
    UNAVAILABLE,
];

pub(in crate::commands::authorities) fn restore_failure_is_transient(error: &str) -> bool {
    TRANSIENT_RESTORE_ERRORS.contains(&error)
}
