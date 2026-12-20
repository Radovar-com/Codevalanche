//! Exact renderer-facing instance custody contract. Plaintext is write-only.
use crate::commands::validation::{
    bool_field, bounded_optional_text, bounded_string, empty_request, enum_field, exact_object,
    integer_in, Checked, Refusal,
};
use serde_json::{Map, Value};

const REQUEST: &str = "connection_request_invalid";
const RESPONSE: &str = "security_state_result_invalid";
const MAX_REVISION: i64 = 9_007_199_254_740_991;
const ERRORS: &[&str] = &[
    "unauthorized_sender",
    "host_authority_unavailable",
    "connection_request_invalid",
    "connection_not_found",
    "connection_request_conflict",
    "connection_revision_conflict",
    "connection_mutation_prepared",
    "connection_mutation_mismatch",
    "connection_credential_mismatch",
    "connection_store_invalid",
    "connection_not_active",
    "connection_provider_unsupported",
    "connection_decrypt_failed",
    "connection_publication_failed",
    "encryption_unavailable",
    "encryption_failed",
    "unknown_provider",
    "empty_secret",
    "secret_too_large",
    "secret_store_invalid_json",
    "secret_store_invalid_version",
    "secret_store_invalid_shape",
    "secret_store_read_failed",
    "secret_store_permission_failed",
    "secret_store_write_failed",
    "connection_deleted",
    "connection_delete_pending",
];

pub(super) fn is_path(path: &str) -> bool {
    matches!(
        path,
        "secrets.connectionsList"
            | "secrets.connectionCreate"
            | "secrets.connectionPrepare"
            | "secrets.connectionActivate"
            | "secrets.connectionDiscard"
            | "secrets.connectionDelete"
    )
}

fn opaque<'a>(value: &'a Value, error: &'static str) -> Checked<&'a str> {
    match value.as_str() {
        Some(id)
            if !id.is_empty()
                && id.len() <= 128
                && id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') =>
        {
            Ok(id)
        }
        _ => Err(Refusal(error)),
    }
}

fn uuid(value: &str) -> bool {
    uuid::Uuid::parse_str(value).is_ok_and(|id| id.to_string() == value)
}

fn connection_id<'a>(value: &'a Value, error: &'static str) -> Checked<&'a str> {
    match value.as_str() {
        Some(id)
            if id.strip_prefix("cvconn_").is_some_and(|raw| {
                uuid(raw)
                    && uuid::Uuid::parse_str(raw).is_ok_and(|id| {
                        id.get_version_num() == 4 && id.get_variant() == uuid::Variant::RFC4122
                    })
            }) =>
        {
            Ok(id)
        }
        _ => Err(Refusal(error)),
    }
}

fn label(object: &Map<String, Value>, error: &'static str) -> Checked<()> {
    let value = bounded_optional_text(object, "label", 256, error)?;
    if value.trim() != value {
        return Err(Refusal(error));
    }
    Ok(())
}

fn expected(object: &Map<String, Value>) -> Checked<()> {
    connection_id(&object["connectionId"], REQUEST)?;
    integer_in(object, "expectedRevision", 0, MAX_REVISION, REQUEST)?;
    if !object["expectedActivationId"].is_null() {
        opaque(&object["expectedActivationId"], REQUEST)?;
    }
    Ok(())
}

pub(super) fn validate_request(path: &str, request: &Value) -> Checked<()> {
    match path {
        "secrets.connectionsList" => empty_request(request, REQUEST),
        "secrets.connectionCreate" => {
            let object =
                exact_object(request, &["requestId", "providerId", "label"], &[], REQUEST)?;
            let request_id = bounded_string(object, "requestId", 36, REQUEST)?;
            if !uuid(request_id) {
                return Err(Refusal(REQUEST));
            }
            let provider = bounded_string(object, "providerId", 64, REQUEST)?;
            if !crate::commands::authorities::secrets_store::is_connection_provider_id(provider) {
                return Err(Refusal(REQUEST));
            }
            label(object, REQUEST)
        }
        "secrets.connectionPrepare" => {
            let object = exact_object(
                request,
                &[
                    "connectionId",
                    "expectedRevision",
                    "expectedActivationId",
                    "patch",
                    "secret",
                ],
                &[],
                REQUEST,
            )?;
            expected(object)?;
            let patch = exact_object(
                &object["patch"],
                &[],
                &["label", "enabledForNewRuns", "runConfig"],
                REQUEST,
            )?;
            if patch.contains_key("label") {
                label(patch, REQUEST)?;
            }
            if patch.contains_key("enabledForNewRuns") {
                bool_field(patch, "enabledForNewRuns", REQUEST)?;
            }
            if let Some(config) = patch.get("runConfig") {
                if crate::commands::authorities::connections_store::normalized_compatible_cloud_run_config(config).is_none() { return Err(Refusal(REQUEST)); }
            }
            let secret = &object["secret"];
            let kind = secret
                .get("operation")
                .and_then(Value::as_str)
                .ok_or(Refusal(REQUEST))?;
            match kind {
                "preserve" | "clear" => {
                    exact_object(secret, &["operation"], &[], REQUEST)?;
                }
                "set" => {
                    let secret = exact_object(secret, &["operation", "value"], &[], REQUEST)?;
                    let value = bounded_string(secret, "value", 8192, REQUEST)?;
                    if value.trim() != value
                        || value
                            .chars()
                            .all(|c| matches!(c, '*' | '•' | '●' | '…' | '.'))
                    {
                        return Err(Refusal(REQUEST));
                    }
                }
                _ => return Err(Refusal(REQUEST)),
            }
            Ok(())
        }
        "secrets.connectionActivate" => {
            let object = exact_object(
                request,
                &[
                    "connectionId",
                    "expectedRevision",
                    "expectedActivationId",
                    "mutationId",
                ],
                &[],
                REQUEST,
            )?;
            expected(object)?;
            opaque(&object["mutationId"], REQUEST)?;
            Ok(())
        }
        "secrets.connectionDiscard" => {
            let object = exact_object(request, &["connectionId", "mutationId"], &[], REQUEST)?;
            connection_id(&object["connectionId"], REQUEST)?;
            opaque(&object["mutationId"], REQUEST)?;
            Ok(())
        }
        "secrets.connectionDelete" => {
            let object = exact_object(request, &["requestId", "connectionId", "expectedRevision", "expectedActivationId"], &[], REQUEST)?;
            if !uuid(bounded_string(object, "requestId", 36, REQUEST)?) { return Err(Refusal(REQUEST)); }
            expected(object)
        }
        _ => Err(Refusal(REQUEST)),
    }
}

fn credential_ref(value: &Value) -> Checked<()> {
    if value.is_null() {
        return Ok(());
    }
    let object = exact_object(value, &["credentialId", "version"], &[], RESPONSE)?;
    opaque(&object["credentialId"], RESPONSE)?;
    opaque(&object["version"], RESPONSE)?;
    Ok(())
}

fn timestamp(value: &Value) -> Checked<()> {
    let Some(value) = value.as_str() else {
        return Err(Refusal(RESPONSE));
    };
    if !value.ends_with('Z')
        || value.as_bytes().get(10) != Some(&b'T')
        || time::OffsetDateTime::parse(value, &time::format_description::well_known::Rfc3339)
            .is_err()
    {
        return Err(Refusal(RESPONSE));
    }
    Ok(())
}

fn dto(value: &Value) -> Checked<()> {
    let row = exact_object(
        value,
        &[
            "connectionId",
            "providerId",
            "label",
            "configRevision",
            "credentialRef",
            "activation",
            "mutationState",
            "createdAt",
            "updatedAt",
        ],
        &["configurationState", "pendingMutationId", "runConfig", "keyHint"],
        RESPONSE,
    )?;
    connection_id(&row["connectionId"], RESPONSE)?;
    if let Some(hint) = row.get("keyHint") {
        // Only a saved key has a hint, and the hint is never more than its last four characters and a date.
        let hint = exact_object(hint, &["lastFour", "savedAt"], &[], RESPONSE)?;
        if row["credentialRef"].is_null()
            || !hint["lastFour"].as_str().is_some_and(crate::commands::authorities::connections_store::is_key_last_four) {
            return Err(Refusal(RESPONSE));
        }
        timestamp(&hint["savedAt"])?;
    }
    let provider = bounded_string(row, "providerId", 64, RESPONSE)?;
    if !crate::commands::authorities::secrets_store::is_connection_provider_id(provider) {
        return Err(Refusal(RESPONSE));
    }
    bounded_optional_text(row, "label", 256, RESPONSE)?;
    if let Some(mutation) = row.get("pendingMutationId") {
        if !mutation.is_null() { opaque(mutation, RESPONSE)?; }
    }
    if let Some(config) = row.get("runConfig") {
        if provider != "openai-compatible-cloud" || row.contains_key("configurationState")
            || crate::commands::authorities::connections_store::normalized_compatible_cloud_run_config(config).is_none() { return Err(Refusal(RESPONSE)); }
    } else if provider == "openai-compatible-cloud" && !row["activation"].is_null() { return Err(Refusal(RESPONSE)); }
    let revision = integer_in(row, "configRevision", 0, MAX_REVISION, RESPONSE)?;
    credential_ref(&row["credentialRef"])?;
    enum_field(
        row,
        "mutationState",
        &["idle", "prepared", "mutation_pending"],
        RESPONSE,
    )?;
    timestamp(&row["createdAt"])?;
    timestamp(&row["updatedAt"])?;
    if let Some(state) = row.get("configurationState") {
        if state != "unsupported_version"
            || !row["activation"].is_null()
            || !row["credentialRef"].is_null()
        {
            return Err(Refusal(RESPONSE));
        }
        return Ok(());
    }
    if row["activation"].is_null() {
        if revision != 0 || !row["credentialRef"].is_null() {
            return Err(Refusal(RESPONSE));
        }
        return Ok(());
    }
    let activation = exact_object(
        &row["activation"],
        &[
            "activationId",
            "connectionId",
            "configRevision",
            "credentialRef",
            "storeEpoch",
            "policyId",
            "policyRevision",
            "enabledForNewRuns",
        ],
        &[],
        RESPONSE,
    )?;
    opaque(&activation["activationId"], RESPONSE)?;
    opaque(&activation["storeEpoch"], RESPONSE)?;
    enum_field(activation, "policyId", &["codevalanche-api-key"], RESPONSE)?;
    integer_in(activation, "policyRevision", 1, 1, RESPONSE)?;
    bool_field(activation, "enabledForNewRuns", RESPONSE)?;
    if revision == 0
        || activation["connectionId"] != row["connectionId"]
        || activation["configRevision"] != row["configRevision"]
        || activation["credentialRef"] != row["credentialRef"]
    {
        return Err(Refusal(RESPONSE));
    }
    Ok(())
}

pub(super) fn validate_response(path: &str, request: &Value, response: &Value) -> Checked<()> {
    if response.get("ok").and_then(Value::as_bool) == Some(false) {
        let failure = exact_object(response, &["ok", "error"], &[], RESPONSE)?;
        enum_field(failure, "error", ERRORS, RESPONSE)?;
        return Ok(());
    }
    let fields: &[&str] = match path {
        "secrets.connectionsList" => &["ok", "connections"],
        "secrets.connectionPrepare" => &[
            "ok",
            "connectionId",
            "mutationId",
            "baseRevision",
            "preparedRevision",
        ],
        "secrets.connectionActivate" => &["ok", "connection", "runtimeState"],
        "secrets.connectionDelete" => &["ok", "connectionId", "runtimeState"],
        "secrets.connectionCreate" | "secrets.connectionDiscard" => &["ok", "connection"],
        _ => return Err(Refusal(RESPONSE)),
    };
    let object = exact_object(response, fields, &["metadataState"], RESPONSE)?;
    if object["ok"].as_bool() != Some(true) {
        return Err(Refusal(RESPONSE));
    }
    if object.contains_key("metadataState") {
        enum_field(object, "metadataState", &["current", "pending"], RESPONSE)?;
    }
    match path {
        "secrets.connectionDelete" => {
            connection_id(&object["connectionId"], RESPONSE)?;
            if object["connectionId"] != request["connectionId"] { return Err(Refusal(RESPONSE)); }
            enum_field(object, "runtimeState", &["ready", "mutation_pending"], RESPONSE)?;
        }
        "secrets.connectionsList" => {
            let rows = object["connections"].as_array().ok_or(Refusal(RESPONSE))?;
            let mut seen = std::collections::BTreeSet::new();
            for row in rows {
                dto(row)?;
                if !seen.insert(row["connectionId"].as_str().unwrap_or_default()) {
                    return Err(Refusal(RESPONSE));
                }
            }
        }
        "secrets.connectionPrepare" => {
            connection_id(&object["connectionId"], RESPONSE)?;
            opaque(&object["mutationId"], RESPONSE)?;
            let base = integer_in(object, "baseRevision", 0, MAX_REVISION, RESPONSE)?;
            let prepared = integer_in(object, "preparedRevision", 1, MAX_REVISION, RESPONSE)?;
            if object["connectionId"] != request["connectionId"]
                || object["baseRevision"] != request["expectedRevision"]
                || prepared != base + 1
            {
                return Err(Refusal(RESPONSE));
            }
        }
        _ => {
            let row = &object["connection"];
            dto(row)?;
            if path == "secrets.connectionCreate" {
                if row["providerId"] != request["providerId"] {
                    return Err(Refusal(RESPONSE));
                }
            } else if row["connectionId"] != request["connectionId"] {
                return Err(Refusal(RESPONSE));
            }
            if path == "secrets.connectionActivate" {
                enum_field(
                    object,
                    "runtimeState",
                    &["ready", "mutation_pending"],
                    RESPONSE,
                )?;
                if row["configRevision"].as_u64()
                    != request["expectedRevision"]
                        .as_u64()
                        .and_then(|r| r.checked_add(1))
                {
                    return Err(Refusal(RESPONSE));
                }
            }
        }
    }
    Ok(())
}
