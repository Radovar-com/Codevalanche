//! Your AIs reads the latest receipt without contacting the local server. Only an
//! explicit generation request sends a prompt, using the configured local endpoint.
use super::{fsx, identity, managed, verification};
use crate::{models, storage, Context, HttpRequest, Response};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::Mutex};

pub(crate) const PATH: &str = "/api/codevalanche-desktop/connections/local-generation";
const CHANGED: &str = "local_generation_connection_changed";
const FAILED: &str = "local_generation_unconfirmed";
static RECEIPT_WRITER: Mutex<()> = Mutex::new(());

#[derive(Deserialize)]
#[serde(
    tag = "intent",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Intent {
    Read {
        driver_id: String,
        connection_id: String,
    },
    Generate {
        driver_id: String,
        connection_id: String,
        model: String,
        expected_endpoint: String,
    },
}

#[derive(PartialEq, Eq)]
struct Target {
    endpoint: String,
    revision: Option<u64>,
}

fn target(ctx: &Context, driver: &str, connection: &str) -> Option<Target> {
    let definition = verification::provider(driver)?;
    if !definition.local_generation {
        return None;
    }
    let env_key = match driver {
        "openai-compatible-local" => "CODEVALANCHE_DESKTOP_OPENAI_COMPATIBLE_LOCAL_BASE_URL",
        "lmstudio" => "CODEVALANCHE_DESKTOP_LMSTUDIO_BASE_URL",
        _ => return None,
    };
    let env = identity::Env::new(ctx.env("CODEVALANCHE_DESKTOP_USER_DATA_DIR"));
    if env.absolute().as_deref() != Some(ctx.user_data.as_path())
        || identity::read_slot(&env, driver).as_deref() != Some(connection)
        || models::activation_refusal(ctx, driver).is_some()
    {
        return None;
    }
    let overlay = managed::read_overlay(&env)?
        .into_iter()
        .find(|row| row.source_key == format!("slot:{driver}"));
    if overlay.as_ref().is_some_and(|row| {
        row.connection_id != connection || row.detached || !row.enabled_for_new_runs
    }) {
        return None;
    }
    let settings = models::settings_value(ctx);
    let declared = settings["providers"]
        .as_array()?
        .iter()
        .find(|row| row["providerId"] == driver)
        .and_then(|row| row["baseUrlOverride"].as_str());
    let base = declared
        .into_iter()
        .chain(ctx.env(env_key))
        .chain(definition.default_base_url.as_deref())
        .map(crate::trim_ecma)
        .find(|base| !base.is_empty())?;
    let url = url::Url::parse(base).ok()?;
    let host = url.host_str()?.trim_matches(['[', ']']);
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || !(host.eq_ignore_ascii_case("localhost")
            || host
                .parse::<std::net::IpAddr>()
                .is_ok_and(|ip| ip.is_loopback()))
    {
        return None;
    }
    let base = url.as_str().trim_end_matches('/');
    let endpoint = if base.ends_with("/v1") {
        base.to_owned()
    } else {
        format!("{base}/v1")
    };
    Some(Target {
        endpoint,
        revision: overlay.map(|row| row.revision),
    })
}

pub(crate) fn admits_target(ctx: &Context, driver: &str, connection: &str) -> bool {
    target(ctx, driver, connection).is_some()
}

fn wire(ctx: &Context, method: &str, url: String, body: Option<Value>) -> Option<Value> {
    let response = ctx
        .transport
        .execute(HttpRequest {
            method: method.into(),
            url,
            headers: BTreeMap::from([
                ("content-type".into(), "application/json".into()),
                ("accept".into(), "application/json".into()),
            ]),
            body: body
                .as_ref()
                .map(|value| serde_json::to_vec(value).expect("plain request body"))
                .unwrap_or_default(),
            timeout_ms: if method == "POST" { 25_000 } else { 5_000 },
            max_bytes: 256 * 1024,
            purpose: "loopback_inference",
        })
        .ok()?;
    if !(200..300).contains(&response.status) {
        return None;
    }
    crate::json_compat::from_slice(&response.body).ok()
}

fn model_name(value: &Value) -> Option<&str> {
    value.as_str().map(crate::trim_ecma).filter(|name| {
        !name.is_empty() && name.chars().count() <= 512 && !name.chars().any(char::is_control)
    })
}

fn generate(ctx: &Context, endpoint: &str, model: &str) -> Option<Value> {
    let catalog = wire(ctx, "GET", format!("{endpoint}/models"), None)?;
    if !catalog["data"]
        .as_array()?
        .iter()
        .any(|row| row["id"].as_str() == Some(model))
    {
        return None;
    }
    let body = json!({ "model": model, "messages": [{ "role": "user", "content": "Reply with OK." }], "max_tokens": 8, "stream": false });
    let answer = wire(
        ctx,
        "POST",
        format!("{endpoint}/chat/completions"),
        Some(body),
    )?;
    // Eight tokens do not reach a thinking model's answer: what it thought is its generation
    // (`reasoning_content` in LM Studio and llama.cpp, `reasoning` in vLLM).
    let message = &answer["choices"][0]["message"];
    if !["content", "reasoning_content", "reasoning"].iter().any(|field| message[*field].as_str().is_some_and(|text| !text.trim().is_empty())) {
        return None;
    }
    Some(json!({ "model": model_name(&answer["model"])?, "observedAtMs": fsx::now_ms() as u64 }))
}

fn receipt(path: &std::path::Path, connection: &str, target: &Target) -> Result<Value, ()> {
    let Some(bytes) = storage::read_bytes(path, 8 * 1024).map_err(|_| ())? else {
        return Ok(Value::Null);
    };
    let stored = crate::json_compat::from_slice(&bytes).map_err(|_| ())?;
    let stored_connection = stored["connectionId"].as_str().ok_or(())?;
    let stored_endpoint = stored["endpoint"].as_str().ok_or(())?;
    let stored_revision = stored.get("revision").ok_or(())?;
    if !stored_revision.is_null() && stored_revision.as_u64().is_none() {
        return Err(());
    }
    if stored_connection != connection
        || stored_endpoint != target.endpoint
        || *stored_revision != json!(target.revision)
    {
        return Ok(Value::Null);
    }
    let proof = &stored["proof"];
    if model_name(&proof["model"]).is_some()
        && proof["observedAtMs"]
            .as_u64()
            .is_some_and(|time| (1..=8_640_000_000_000_000).contains(&time))
    {
        return Ok(proof.clone());
    }
    Err(())
}

pub(crate) fn serve(ctx: &Context, body: &[u8]) -> Response {
    let Ok(intent) = serde_json::from_slice::<Intent>(body) else {
        return Response::error(400, "local_generation_request_invalid");
    };
    let (driver, connection, run) = match &intent {
        Intent::Read {
            driver_id,
            connection_id,
        } => (driver_id, connection_id, None),
        Intent::Generate {
            driver_id,
            connection_id,
            model,
            expected_endpoint,
        } => (driver_id, connection_id, Some((model, expected_endpoint))),
    };
    let Some(admitted) = target(ctx, driver, connection) else {
        return Response::error(409, CHANGED);
    };
    let path = ctx
        .user_data
        .join("connection-evidence")
        .join(format!("{driver}.json"));
    let Some((model, expected_endpoint)) = run else {
        return match receipt(&path, connection, &admitted) {
            Ok(proof) => Response::json(
                200,
                json!({ "ok": true, "endpoint": admitted.endpoint, "proof": proof }),
            ),
            Err(()) => Response::json(
                503,
                json!({ "ok": false, "endpoint": admitted.endpoint, "error": "local_generation_receipt_unavailable" }),
            ),
        };
    };
    if expected_endpoint != &admitted.endpoint {
        return Response::error(409, CHANGED);
    }
    if model.trim() != model
        || model.is_empty()
        || model.chars().count() > 512
        || model.chars().any(char::is_control)
    {
        return Response::error(400, "local_generation_request_invalid");
    }
    let Some(confirmed) = generate(ctx, &admitted.endpoint, model) else {
        return Response::error(502, FAILED);
    };
    let Ok(_writer) = RECEIPT_WRITER.lock() else {
        return Response::error(503, FAILED);
    };
    if target(ctx, driver, connection).as_ref() != Some(&admitted) {
        return Response::error(409, CHANGED);
    }
    let previous = receipt(&path, connection, &admitted).unwrap_or(Value::Null);
    let proof = if previous["observedAtMs"].as_u64() > confirmed["observedAtMs"].as_u64() {
        previous
    } else {
        if storage::write_json_atomic(&path, &json!({ "connectionId": connection, "endpoint": admitted.endpoint, "revision": admitted.revision, "proof": confirmed })).is_err() {
            return Response::error(503, FAILED);
        }
        confirmed
    };
    Response::json(
        200,
        json!({ "ok": true, "endpoint": admitted.endpoint, "proof": proof }),
    )
}
