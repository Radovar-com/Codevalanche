//! The Local AI default intent borrows the canonical Settings authority.
use super::{Context, LocalError, Value};
use crate::{json_compat, settings_document};
use codevalanche_settings_domain::{LosslessValue, NoRuntimeEvidence, SettingsStore};

fn unavailable() -> LocalError {
    LocalError::new(
        409,
        "settings_unavailable",
        "Desktop settings are unavailable, so the Local AI action was not started.",
    )
}

fn conflict() -> LocalError {
    LocalError::new(
        409,
        "settings_revision_conflict",
        "Desktop settings changed before this action could be saved.",
    )
}

pub(super) fn endpoint_valid(id: &str, text: &str) -> bool {
    let Ok(url) = url::Url::parse(text) else {
        return false;
    };
    if !["http", "https"].contains(&url.scheme()) {
        return false;
    }
    if !["creator-local", "lmstudio", "openai-compatible-local"].contains(&id) {
        return true;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.trim_matches(['[', ']']).to_ascii_lowercase();
    host == "localhost"
        || host == "::1"
        || host == "0:0:0:0:0:0:0:1"
        || host
            .parse::<std::net::Ipv4Addr>()
            .is_ok_and(|ip| ip.octets()[0] == 127)
}

pub(super) fn load_file(ctx: &Context) -> Option<Value> {
    settings_document::read_declared_file(ctx)
}

pub(super) fn load(ctx: &Context) -> Result<settings_document::Snapshot, LocalError> {
    settings_document::read(ctx).map_err(|_| unavailable())
}

pub(super) fn set_default(
    ctx: &Context,
    expected: &settings_document::Snapshot,
    model_id: &str,
) -> Result<Value, LocalError> {
    let environment = settings_document::environment(ctx).ok_or_else(unavailable)?;
    // The store verifies the revision from the action's first bounded read
    // under the same lock used by every Settings writer.
    let store = SettingsStore::new(environment);
    let result = store
        .mutate_lossless(Some(expected.revision()), &NoRuntimeEvidence, |current| {
            let mut next = current.clone();
            if next["defaultModelId"].as_str() != Some(model_id)
                && next.get("defaultModelPreference").is_some()
            {
                next["defaultModelPreference"] = LosslessValue::Null;
            }
            next["defaultModelId"] = LosslessValue::String(model_id.into());
            if let Some(rows) = next["providers"].as_array_mut() {
                for row in rows {
                    if row["providerId"] == "creator-local" && row["activation"] != "disabled" {
                        row["enabled"] = LosslessValue::Bool(true);
                    }
                }
            }
            next
        })
        .map_err(|error| {
            if error.to_string() == "settings_write_busy" {
                LocalError::new(
                    409,
                    "settings_write_busy",
                    "Desktop settings are being written.",
                )
            } else {
                unavailable()
            }
        })?;
    if result["ok"] != true {
        return Err(if result["error"] == "settings_revision_conflict" {
            conflict()
        } else {
            unavailable()
        });
    }
    Ok(json_compat::from_host(&result["settings"].to_serde_lossy()))
}

#[cfg(test)]
#[test]
fn local_ai_default_uses_settings_revision_and_leaves_refused_bytes_intact() {
    let (_temp, mut ctx) = settings_document::tests::profile();
    let path = settings_document::path(&ctx).unwrap();
    let first = load(&ctx).unwrap();
    assert!(!path.exists());
    let saved = set_default(&ctx, &first, "creator-local:fixture").unwrap();
    assert_eq!(saved["defaultModelId"], "creator-local:fixture");
    let previous_bytes = std::fs::read(&path).unwrap();

    let refused = set_default(&ctx, &first, "creator-local:stale").unwrap_err();
    assert_eq!(refused.code, "settings_revision_conflict");
    assert_eq!(std::fs::read(&path).unwrap(), previous_bytes);

    let latest = load(&ctx).unwrap();
    std::fs::write(&path, b"{broken").unwrap();
    let refused = set_default(&ctx, &latest, "creator-local:corrupt").unwrap_err();
    assert_eq!(refused.code, "settings_unavailable");
    assert_eq!(std::fs::read(&path).unwrap(), b"{broken");

    let named = ctx.user_data.join("other.json");
    std::fs::write(&named, &previous_bytes).unwrap();
    ctx.env.insert(
        "CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(),
        named.to_str().unwrap().into(),
    );
    let expected = load(&ctx).unwrap();
    let refused = set_default(&ctx, &expected, "creator-local:wrong-file").unwrap_err();
    assert_eq!(refused.code, "settings_unavailable");
    assert_eq!(std::fs::read(&named).unwrap(), previous_bytes);
}
