//! Antigravity already installed on the PC (the person's own `agy`)
//! and signed in with Google shows up connected by itself, with no Settings step.
//! Nothing is downloaded for it, a signed-out `agy` is left for Settings'
//! Connect, and a connection the person removed is never added back (the fixed
//! request id stays a removal tombstone in the store).
use super::flow::{self, Dependencies, Fail, Installed};
use super::user_antigravity;
use crate::acp_connections::store;
use serde_json::json;
use std::path::Path;

/// The one request this automatic connection is made with.
pub const REQUEST_ID: &str = "a9e1a9e1-7a5c-4c0d-8e6f-00000000a9e1";

/// Why nothing was connected (for the log and the tests).
#[derive(Debug, PartialEq, Eq)]
pub enum Skipped {
    /// Antigravity has a connection, or had one the person removed.
    AlreadyDecided,
    /// Not offered on this platform.
    Unsupported,
    /// The found program is not the person's own `agy` (nothing is downloaded here).
    NotOwnInstall,
    /// `agy` answered, but no Google account is signed in: Settings keeps Connect.
    SignedOut,
}

fn decided(root: &Path) -> Result<bool, Fail> {
    Ok(store::read_all(root)?.iter().any(|row| {
        row["requestId"] == REQUEST_ID || (row["agentId"] == "dedicated:antigravity" && row["detached"] != true)
    }))
}

/// `own` is the person's own `agy`, found by the caller (`user_antigravity::locate`).
pub fn adopt(root: &Path, own: Installed, deps: &dyn Dependencies) -> Result<Result<String, Skipped>, Fail> {
    if decided(root)? {
        return Ok(Err(Skipped::AlreadyDecided));
    }
    if deps.dedicated(user_antigravity::AGENT_ID).is_none() {
        return Ok(Err(Skipped::Unsupported));
    }
    if !user_antigravity::is_user_installation(&own.installation) {
        return Ok(Err(Skipped::NotOwnInstall));
    }
    // A silent check first, in its own scratch home: only a signed-in agy becomes a connection.
    let launch = json!({"command":own.command,"args":own.args,"environment":own.environment,
        "dedicatedAgent":user_antigravity::AGENT_ID,"credentialConnectionId":null});
    let home = root.join("acp-auto").join(user_antigravity::AGENT_ID);
    let checked = deps.probe(&launch, &home, None, Some(&own.installation))?;
    if checked["sessionCreated"] != true {
        return Ok(Err(Skipped::SignedOut));
    }
    let done = flow::connect(
        root,
        &json!({"requestId":REQUEST_ID,"agentId":user_antigravity::AGENT_ID,"label":"","kind":"dedicated"}),
        deps,
    )?;
    Ok(Ok(done["connectionId"].as_str().map(str::to_owned).unwrap_or_default()))
}

