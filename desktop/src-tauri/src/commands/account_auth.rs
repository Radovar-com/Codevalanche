//! Tauri command adapters for the eight account-authentication methods.
//!
//! Contract: `lib/desktop/host-contract/codevalancheDesktopHostAccountAuthSchemas.ts`.
//! Injected authority: `account-auth-ipc.cjs` over `account-auth.cjs`, and the
//! Rust credential authority behind them. Credential and grant material stays
//! there: the renderer receives state and named actions, and this adapter
//! refuses any answer that carries a token back across the boundary.
//!
//! `accountAuth.start` takes a MODE from a closed list and nothing else — no
//! issuer, no redirect, no scope. That is what keeps a compromised window from
//! pointing the sign-in flow at an identity provider it chose.

use serde_json::Value;

use super::validation::{empty_request, exact_object, Checked, Refusal};

pub const PATHS: &[&str] = &[
    "accountAuth.cancel",
    "accountAuth.getState",
    "accountAuth.listAccounts",
    "accountAuth.onState",
    "accountAuth.signOut",
    "accountAuth.skip",
    "accountAuth.start",
    "accountAuth.switchAccount",
];

const REQUEST_INVALID: &str = "account_auth_request_invalid";
const RESULT_INVALID: &str = "account_auth_result_invalid";
const MODES: &[&str] = &["signin", "signup", "google", "apple", "github"];
const PHASES: &[&str] = &[
    "idle",
    // The boot restore, which no renderer starts: the shell re-establishes a
    // stored session before the window navigates, and says so, so a chrome that
    // mounts mid-restore knows the identity is not yet known rather than
    // painting for Guest. See `restore_at_boot`.
    "restoring",
    "waiting_browser",
    "exchanging",
    "admitting",
    "success",
    "error",
];
const STATE_MODES: &[&str] = &[
    "signin", "signup", "google", "apple", "github", "skip", "switch", "restore",
];
const TOP_LEVEL_ERRORS: &[&str] = &[
    "unauthorized_sender",
    "host_authority_unavailable",
    "account_auth_not_ready",
    "account_auth_not_implemented",
    "account_auth_skip_unavailable",
    REQUEST_INVALID,
    RESULT_INVALID,
];

const ACCOUNTS: &[&str] = &["configured", "disabled", "misconfigured"];
const CAPABILITY_FIELDS: &[&str] = &["accounts", "signup", "google", "apple", "github", "localFallback"];
const USER_FIELDS: &[&str] = &[
    "userId", "tenantId", "displayName", "email", "avatarUrl", "roles", "issuer", "created",
];
const ACCOUNT_FIELDS: &[&str] = &[
    "accountRef", "active", "userId", "tenantId", "displayName", "email", "avatarUrl", "roles",
    "created", "lastOnlineAuthAt",
];
const OFFLINE_FIELDS: &[&str] = &["active", "graceUntil", "lastOnlineAuthAt"];
const GUEST_FIELDS: &[&str] = &["active", "unlimited", "graceUntil", "lastOnlineAuthAt"];
const ACCOUNT_REF_CHARS: usize = 43;
const ERROR_CODE_MAX: usize = 256;
const ID_MAX: usize = 256;
const DISPLAY_NAME_MAX: usize = 512;
const EMAIL_MAX: usize = 320;
const URL_MAX: usize = 2_048;
const ROLE_MAX: usize = 128;
const ROLES_MAX: usize = 64;
const ACCOUNTS_MAX: usize = 32;

/// `acct_` plus 43 base64url characters — the ref the token store mints.
fn is_account_ref(value: &str) -> bool {
    value.strip_prefix("acct_").is_some_and(|suffix| {
        suffix.len() == ACCOUNT_REF_CHARS
            && suffix
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    })
}

pub trait AccountAuthAuthority {
    fn invoke(&self, path: &str, request: &Value) -> Value;
}

pub fn validate_request(path: &str, request: &Value) -> Checked<()> {
    match path {
        "accountAuth.cancel"
        | "accountAuth.getState"
        | "accountAuth.listAccounts"
        | "accountAuth.onState"
        | "accountAuth.signOut"
        | "accountAuth.skip" => empty_request(request, REQUEST_INVALID),
        "accountAuth.start" => {
            // The mode crosses BARE on this channel, exactly as the preload
            // sends it. A record here would be a place to put an issuer.
            match request.as_str() {
                Some(mode) if MODES.contains(&mode) => Ok(()),
                _ => Err(Refusal(REQUEST_INVALID)),
            }
        }
        "accountAuth.switchAccount" => {
            let object = exact_object(request, &["accountRef"], &[], REQUEST_INVALID)?;
            match object.get("accountRef").and_then(Value::as_str) {
                // The Electron handler accepts an unbounded arbitrary string
                // before the controller lookup; the adapter requires the ref
                // shape the store actually mints.
                Some(account_ref) if is_account_ref(account_ref) => Ok(()),
                _ => Err(Refusal(REQUEST_INVALID)),
            }
        }
        _ => Err(Refusal(REQUEST_INVALID)),
    }
}

/// Credential material never crosses this bridge.
///
/// Checked by NAME across the whole answer, not just its top level, because the
/// state envelope nests a user record and an accounts list.
fn carries_credential_material(value: &Value) -> bool {
    match value {
        Value::Object(object) => {
            object.keys().any(|key| {
                matches!(
                    key.as_str(),
                    "accessToken"
                        | "refreshToken"
                        | "idToken"
                        | "token"
                        | "secret"
                        | "password"
                        | "clientSecret"
                        | "codeVerifier"
                )
            }) || object.values().any(carries_credential_material)
        }
        Value::Array(entries) => entries.iter().any(carries_credential_material),
        _ => false,
    }
}

fn exact_record<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a serde_json::Map<String, Value>> {
    let object = value.as_object()?;
    (object.len() == keys.len() && keys.iter().all(|key| object.contains_key(*key)))
        .then_some(object)
}

fn bounded_text(value: &Value, minimum: usize, maximum: usize) -> bool {
    value.as_str().is_some_and(|text| {
        let length = text.encode_utf16().count();
        length >= minimum && length <= maximum
    })
}

fn nullable_text(value: &Value, minimum: usize, maximum: usize) -> bool {
    value.is_null() || bounded_text(value, minimum, maximum)
}

fn error_code(value: &Value) -> bool {
    value.as_str().is_some_and(|code| {
        !code.is_empty()
            && code.len() <= ERROR_CODE_MAX
            && code.bytes().all(|byte| {
                byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"_:-".contains(&byte)
            })
    })
}

fn timestamp(value: &Value) -> bool {
    value.as_str().is_some_and(|text| {
        time::OffsetDateTime::parse(text, &time::format_description::well_known::Rfc3339).is_ok()
    })
}

fn http_url(value: &Value) -> bool {
    bounded_text(value, 0, URL_MAX)
        && value.as_str().is_some_and(|text| {
            (text.starts_with("https://") || text.starts_with("http://"))
                && url::Url::parse(text).is_ok()
        })
}

fn nullable_http_url(value: &Value) -> bool {
    value.is_null() || http_url(value)
}

fn roles(value: &Value) -> bool {
    value.as_array().is_some_and(|roles| {
        roles.len() <= ROLES_MAX && roles.iter().all(|role| bounded_text(role, 1, ROLE_MAX))
    })
}

fn capabilities(value: &Value) -> bool {
    let Some(record) = exact_record(value, CAPABILITY_FIELDS) else {
        return false;
    };
    record["accounts"].as_str().is_some_and(|accounts| ACCOUNTS.contains(&accounts))
        && CAPABILITY_FIELDS.iter().all(|key| *key == "accounts" || record[*key].is_boolean())
}

fn user(value: &Value) -> bool {
    let Some(record) = exact_record(value, USER_FIELDS) else {
        return false;
    };
    nullable_text(&record["userId"], 1, ID_MAX)
        && nullable_text(&record["tenantId"], 1, ID_MAX)
        && nullable_text(&record["displayName"], 0, DISPLAY_NAME_MAX)
        && nullable_text(&record["email"], 0, EMAIL_MAX)
        && nullable_http_url(&record["avatarUrl"])
        && roles(&record["roles"])
        && nullable_http_url(&record["issuer"])
        && record["created"].is_boolean()
}

fn offline(value: &Value) -> bool {
    if value.is_null() {
        return true;
    }
    let unlimited = value.get("unlimited").is_some();
    let Some(record) = exact_record(value, if unlimited { GUEST_FIELDS } else { OFFLINE_FIELDS }) else {
        return false;
    };
    record["active"] == true
        && timestamp(&record["lastOnlineAuthAt"])
        && if unlimited {
            record["unlimited"] == true && record["graceUntil"].is_null()
        } else {
            timestamp(&record["graceUntil"])
        }
}

fn state(value: &Value) -> bool {
    let Some(record) = exact_record(
        value,
        &[
            "phase",
            "mode",
            "errorCode",
            "user",
            "offline",
            "capabilities",
        ],
    ) else {
        return false;
    };
    record["phase"]
        .as_str()
        .is_some_and(|phase| PHASES.contains(&phase))
        && (record["mode"].is_null()
            || record["mode"]
                .as_str()
                .is_some_and(|mode| STATE_MODES.contains(&mode)))
        && (record["errorCode"].is_null() || error_code(&record["errorCode"]))
        && (record["user"].is_null() || user(&record["user"]))
        && offline(&record["offline"])
        && capabilities(&record["capabilities"])
}

fn account(value: &Value) -> bool {
    let Some(record) = exact_record(value, ACCOUNT_FIELDS) else {
        return false;
    };
    record["accountRef"].as_str().is_some_and(is_account_ref)
        && record["active"].is_boolean()
        && nullable_text(&record["userId"], 1, ID_MAX)
        && nullable_text(&record["tenantId"], 1, ID_MAX)
        && nullable_text(&record["displayName"], 0, DISPLAY_NAME_MAX)
        && nullable_text(&record["email"], 0, EMAIL_MAX)
        && nullable_http_url(&record["avatarUrl"])
        && roles(&record["roles"])
        && record["created"].is_boolean()
        && (record["lastOnlineAuthAt"].is_null() || timestamp(&record["lastOnlineAuthAt"]))
}

fn account_list(value: &Value) -> bool {
    let Some(record) = value.as_object() else {
        return false;
    };
    let Some(accounts) = record.get("accounts").and_then(Value::as_array) else {
        return false;
    };
    if record.get("ok") == Some(&Value::Bool(false)) {
        return exact_record(value, &["ok", "reason", "activeAccountRef", "accounts"]).is_some()
            && error_code(&record["reason"])
            && record["activeAccountRef"].is_null()
            && accounts.is_empty();
    }
    record.get("ok") == Some(&Value::Bool(true))
        && exact_record(value, &["ok", "activeAccountRef", "accounts"]).is_some()
        && (record["activeAccountRef"].is_null()
            || record["activeAccountRef"]
                .as_str()
                .is_some_and(is_account_ref))
        && accounts.len() <= ACCOUNTS_MAX
        && accounts.iter().all(account)
}

pub fn validate_response(path: &str, response: &Value) -> Checked<()> {
    if carries_credential_material(response) {
        return Err(Refusal(RESULT_INVALID));
    }
    let accepted = if path == "accountAuth.onState" {
        state(response)
    } else if let Some(object) = response.as_object() {
        match object.get("ok").and_then(Value::as_bool) {
            Some(false) => {
                exact_record(response, &["ok", "error"]).is_some()
                    && object["error"]
                        .as_str()
                        .is_some_and(|error| TOP_LEVEL_ERRORS.contains(&error))
            }
            Some(true) => {
                exact_record(response, &["ok", "state"]).is_some()
                    && if path == "accountAuth.listAccounts" {
                        account_list(&object["state"])
                    } else {
                        state(&object["state"])
                    }
            }
            None => false,
        }
    } else {
        false
    };
    if accepted {
        Ok(())
    } else {
        Err(Refusal(RESULT_INVALID))
    }
}

pub fn dispatch<A: AccountAuthAuthority>(authority: &A, path: &str, request: &Value) -> Value {
    if let Err(refusal) = validate_request(path, request) {
        return refusal.to_value();
    }
    let response = authority.invoke(path, request);
    match validate_response(path, &response) {
        Ok(()) => response,
        Err(refusal) => refusal.to_value(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    struct StubAuthority(Value);

    impl AccountAuthAuthority for StubAuthority {
        fn invoke(&self, _path: &str, _request: &Value) -> Value {
            self.0.clone()
        }
    }

    fn account_ref() -> String {
        format!("acct_{}", "A".repeat(43))
    }

    fn account_summary(account_ref: &str) -> Value {
        json!({
            "accountRef": account_ref,
            "active": true,
            "userId": Value::Null,
            "tenantId": Value::Null,
            "displayName": Value::Null,
            "email": Value::Null,
            "avatarUrl": Value::Null,
            "roles": [],
            "created": false,
            "lastOnlineAuthAt": Value::Null,
        })
    }

    fn state_result() -> Value {
        json!({
            "ok": true,
            "state": {
                "phase": "success",
                "mode": "signin",
                "errorCode": Value::Null,
                "user": { "userId": "u1", "tenantId": "t1", "displayName": "Owner",
                          "email": Value::Null, "avatarUrl": Value::Null, "roles": [],
                          "issuer": Value::Null, "created": false },
                "offline": Value::Null,
                "capabilities": { "accounts": "configured", "signup": true, "google": true,
                                  "apple": false, "github": true, "localFallback": true }
            }
        })
    }

    #[test]
    fn the_adapter_covers_all_eight_account_auth_methods() {
        assert_eq!(PATHS.len(), 8);
    }

    #[test]
    fn start_takes_a_mode_from_a_closed_list_and_nothing_else() {
        for mode in MODES {
            assert!(
                validate_request("accountAuth.start", &json!(mode)).is_ok(),
                "{mode}"
            );
        }
        for hostile in [
            json!("switch"),
            json!("skip"),
            // a record would be somewhere to put an issuer or a redirect
            json!({ "mode": "signin" }),
            json!({ "mode": "signin", "issuer": "https://evil.example" }),
            Value::Null,
            json!(1),
        ] {
            assert!(
                validate_request("accountAuth.start", &hostile).is_err(),
                "accepted {hostile}"
            );
        }
    }

    #[test]
    fn switch_account_requires_a_ref_the_store_could_have_minted() {
        assert!(validate_request(
            "accountAuth.switchAccount",
            &json!({ "accountRef": account_ref() })
        )
        .is_ok());
        for hostile in [
            json!({ "accountRef": "acct_short" }),
            json!({ "accountRef": "" }),
            json!({ "accountRef": "../../other" }),
            json!({ "accountRef": account_ref(), "force": true }),
            json!({}),
        ] {
            assert!(
                validate_request("accountAuth.switchAccount", &hostile).is_err(),
                "accepted {hostile}"
            );
        }
    }

    #[test]
    fn the_zero_argument_actions_refuse_a_payload() {
        for path in [
            "accountAuth.cancel",
            "accountAuth.getState",
            "accountAuth.listAccounts",
            "accountAuth.onState",
            "accountAuth.signOut",
            "accountAuth.skip",
        ] {
            assert!(validate_request(path, &Value::Null).is_ok(), "{path}");
            assert!(
                validate_request(path, &json!({ "mode": "signin" })).is_err(),
                "{path}"
            );
        }
    }

    #[test]
    fn no_answer_may_carry_credential_material() {
        assert_eq!(
            dispatch(
                &StubAuthority(state_result()),
                "accountAuth.getState",
                &Value::Null
            ),
            state_result()
        );
        for leak in [
            json!({ "ok": true, "state": { "phase": "success", "accessToken": "ey..." } }),
            json!({ "ok": true, "state": { "phase": "success", "user": { "refreshToken": "r" } } }),
            json!({ "ok": true, "state": { "phase": "success", "user": { "roles": [{ "token": "t" }] } } }),
        ] {
            assert_eq!(
                dispatch(
                    &StubAuthority(leak.clone()),
                    "accountAuth.getState",
                    &Value::Null
                )["ok"],
                json!(false),
                "forwarded {leak}"
            );
        }
    }

    #[test]
    fn explicit_unlimited_offline_state_is_valid_without_a_fake_deadline() {
        let mut honest = state_result();
        honest["state"]["offline"] = json!({"active": true, "unlimited": true,
            "graceUntil": null, "lastOnlineAuthAt": "2020-01-01T00:00:00.000Z"});
        assert_eq!(
            dispatch(
                &StubAuthority(honest.clone()),
                "accountAuth.getState",
                &Value::Null
            ),
            honest
        );
    }

    #[test]
    fn a_half_filled_offline_grace_window_is_refused() {
        let mut honest = state_result();
        honest["state"]["offline"] = json!({
            "active": true,
            "graceUntil": "2026-09-01T00:00:00.000Z",
            "lastOnlineAuthAt": "2026-08-30T00:00:00.000Z"
        });
        assert_eq!(
            dispatch(
                &StubAuthority(honest.clone()),
                "accountAuth.getState",
                &Value::Null
            ),
            honest
        );
        for partial in [
            json!({ "active": true }),
            json!({ "active": false, "graceUntil": "x", "lastOnlineAuthAt": "y" }),
            json!({ "active": true, "graceUntil": "x" }),
        ] {
            let mut response = state_result();
            response["state"]["offline"] = partial.clone();
            assert_eq!(
                dispatch(
                    &StubAuthority(response),
                    "accountAuth.getState",
                    &Value::Null
                )["ok"],
                json!(false),
                "accepted {partial}"
            );
        }
    }

    #[test]
    fn listed_accounts_must_carry_real_refs() {
        let honest = json!({
            "ok": true,
            "state": { "ok": true, "activeAccountRef": account_ref(),
                       "accounts": [account_summary(&account_ref())] }
        });
        assert_eq!(
            dispatch(
                &StubAuthority(honest.clone()),
                "accountAuth.listAccounts",
                &Value::Null
            ),
            honest
        );
        let forged = json!({
            "ok": true,
            "state": { "ok": true, "activeAccountRef": Value::Null,
                       "accounts": [account_summary("acct_x")] }
        });
        assert_eq!(
            dispatch(
                &StubAuthority(forged),
                "accountAuth.listAccounts",
                &Value::Null
            )["ok"],
            json!(false)
        );
    }

    #[test]
    fn a_typed_refusal_passes_through_untouched() {
        let refusal = json!({ "ok": false, "error": "account_auth_not_ready" });
        assert_eq!(
            dispatch(
                &StubAuthority(refusal.clone()),
                "accountAuth.getState",
                &Value::Null
            ),
            refusal
        );
    }

    #[test]
    fn response_validator_agrees_with_the_shared_account_auth_corpus() {
        let corpus: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/account-auth-contract-corpus.json"
        ))
        .expect("account auth corpus");
        assert_eq!(corpus["version"], json!(1));

        for row in corpus["cases"].as_array().expect("cases") {
            let id = row["id"].as_str().expect("case id");
            let kind = row["kind"].as_str().expect("case kind");
            let base = row["base"].as_str().unwrap_or(kind);
            let mut value = corpus["bases"][base].clone();
            for patch in row["patch"].as_array().into_iter().flatten() {
                let path: Vec<&str> = patch["path"]
                    .as_array()
                    .expect("patch path")
                    .iter()
                    .map(|part| part.as_str().expect("path segment"))
                    .collect();
                let mut cursor = &mut value;
                for segment in &path[..path.len() - 1] {
                    cursor = cursor.get_mut(*segment).expect("patch parent");
                }
                let object = cursor.as_object_mut().expect("patch object");
                let key = path.last().expect("patch leaf").to_string();
                if patch["remove"] == json!(true) {
                    object.remove(&key);
                } else {
                    object.insert(key, patch["value"].clone());
                }
            }
            let path = match kind {
                "state_result" => "accountAuth.getState",
                "list_result" => "accountAuth.listAccounts",
                "state_event" => "accountAuth.onState",
                _ => panic!("unknown case kind: {kind}"),
            };
            assert_eq!(
                validate_response(path, &value).is_ok(),
                row["accepted"].as_bool().expect("expected verdict"),
                "{id}"
            );
        }

        for code in corpus["topLevelErrors"]
            .as_array()
            .expect("top-level errors")
        {
            let value = json!({ "ok": false, "error": code });
            for path in ["accountAuth.getState", "accountAuth.listAccounts"] {
                assert!(validate_response(path, &value).is_ok(), "{path}: {code}");
            }
        }
        for code in corpus["stateErrorCodes"].as_array().expect("state errors") {
            let mut value = corpus["bases"]["state_result"].clone();
            value["state"]["phase"] = json!("error");
            value["state"]["mode"] = json!("restore");
            value["state"]["errorCode"] = code.clone();
            assert!(
                validate_response("accountAuth.getState", &value).is_ok(),
                "state error: {code}"
            );
        }
        for reason in corpus["listFailureReasons"]
            .as_array()
            .expect("list reasons")
        {
            let mut value = corpus["bases"]["list_result"].clone();
            value["state"] = json!({
                "ok": false,
                "reason": reason,
                "activeAccountRef": Value::Null,
                "accounts": [],
            });
            assert!(
                validate_response("accountAuth.listAccounts", &value).is_ok(),
                "list reason: {reason}"
            );
        }
    }
}
