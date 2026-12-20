//! The configured routes' reads of the process's one runtime authority
//! (`connections_runtime::RuntimeAuthority`, the one runs capture from), in the
//! ordered types these routes compare with.
use super::{
    ojson::{self, J},
    schema::{self, Activation, Inventory, RunConfig},
};
use crate::connections_runtime::{RunLease, RuntimeAuthority};

/// The authority's frames are the shell's own values; they reach these routes as
/// JSON text, read into the ordered values the routes compare.
fn ordered(value: &dyn std::fmt::Display) -> Option<J> {
    ojson::parse(&value.to_string())
}

/// `publicInventory()`: the state word and the snapshot, when one parses.
pub fn public_inventory(authority: &RuntimeAuthority) -> (String, Option<Inventory>) {
    let (state, snapshot) = authority.public_inventory();
    (state, snapshot.as_ref().and_then(|value| ordered(value)).and_then(|value| schema::inventory(&value)))
}

/// A captured run lease with its public activation.
#[derive(Clone)]
pub struct Lease {
    pub run: RunLease,
    pub connection_id: String,
    pub provider_id: &'static str,
    pub activation: Activation,
}

/// `capture(connectionId, providerId)`.
pub fn capture(authority: &RuntimeAuthority, connection_id: &str, provider_id: &'static str) -> Result<Option<Lease>, &'static str> {
    let Some(run) = authority.capture(connection_id, provider_id)? else { return Ok(None) };
    let activation = ordered(run.activation()).and_then(|value| schema::activation(&value)).ok_or("connection_run_lease_invalid")?;
    Ok(Some(Lease { connection_id: run.connection_id().to_owned(), provider_id, activation, run }))
}

/// `readRunConfig(lease)`: none (`{}`) or the cloud endpoint.
pub fn read_run_config(authority: &RuntimeAuthority, lease: &Lease) -> Result<RunConfig, &'static str> {
    let value = authority.read_run_config(&lease.run)?;
    if value.is_null() {
        return Ok(RunConfig::Empty);
    }
    ordered(&value).and_then(|value| schema::run_config(&value)).ok_or("connection_run_lease_invalid")
}
