//! The Claude subscription usage row a native run observed, filed where the
//! usage page reads it. Ported from the incumbent collector's
//! `writeCodevalancheDesktopProviderUsage("anthropic-cli", ...)`: the Node
//! runtime wrote it after every turn; native runs observed the same
//! `rate_limit_event` but filed it nowhere, so the page kept the last
//! Node-era reading.
use super::{accounts, fn2, Provider};
use crate::ports::{BoundUsage, ModelChoice};
use serde_json::Value;

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Files `row` for the Claude account the run launched with (`environment`
/// names its home). The row names that account only as the store's digest,
/// so a different sign-in never inherits it. Best effort: a run never fails
/// because its usage could not be written.
pub(super) fn record_claude(
    context: &fn2::Context,
    environment: &std::collections::BTreeMap<String, String>,
    connection_id: &str,
    row: &Value,
) -> bool {
    let mut context = context.clone();
    // Only the launch's Claude home crosses over: the child's environment is
    // filtered for the CLI, while the store and profiles are the app's own.
    match environment.get("CLAUDE_CONFIG_DIR") {
        Some(home) => context.env.insert("CLAUDE_CONFIG_DIR".into(), home.clone()),
        None => context.env.remove("CLAUDE_CONFIG_DIR"),
    };
    context.now_ms = now_ms();
    let Some(credential) = fn2::usage::claude_account_fingerprint(&context) else {
        return false;
    };
    let mut patch = row.clone();
    patch["credentialFingerprint"] = Value::from(credential);
    // A saved named account keeps its own row; the main sign-in keeps the
    // provider row (its connection id unchanged, as Node left it).
    let profile = accounts::profile_row(&context, Provider::Claude, connection_id)
        .and_then(|profile| profile["connectionId"].as_str().map(str::to_owned));
    patch["connectionId"] = profile.clone().map(Value::from).unwrap_or(Value::Null);
    fn2::usage::write_provider_usage(
        &context,
        "anthropic-cli",
        &fn2::json_compat::from_host(&patch),
        fn2::usage::WriteOptions {
            connection_row_only: profile.is_some(),
            merge_rate_limit_windows: true,
            ..Default::default()
        },
    )
}

/// The stored reading of the account `context` is signed in with. `physical` is
/// the account's own connection id, where a named account's row is filed; the
/// provider row belongs to the default account only.
pub(super) fn bound(context: &fn2::Context, choice: &ModelChoice, physical: Option<&str>) -> BoundUsage {
    let usage = fn2::usage::read_bound_snapshot(context);
    let driver = &choice.driver_id;
    [Some(choice.connection_id.as_str()), physical]
        .into_iter()
        .flatten()
        .find_map(|id| usage.get(&format!("{driver}@{id}")))
        .or_else(|| usage.get(driver))
        .map(fn2::json_compat::to_host)
        .filter(|row| !row.is_null())
        .map_or(BoundUsage::Unknown, BoundUsage::Observed)
}
