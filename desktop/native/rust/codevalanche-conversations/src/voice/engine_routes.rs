use super::*;
use super::super::replies::{ActionFailure, EngineGet, EnginePost, Failure, Flag};
pub(super) fn selection(v: &Value) -> (String, bool) {
    if let Some(route) = v["route"].as_str().filter(|s| !s.trim().is_empty()) {
        let route = match route.trim() {
            "groq" => "groq",
            "openai" | "provider" => "openai",
            _ => "local",
        };
        return (
            route.into(),
            route == "local" && v["cloudFallback"].as_bool().unwrap_or(false),
        );
    }
    match v["preference"].as_str().map(str::trim) {
        Some("provider") => ("openai".into(), false),
        Some("local") => ("local".into(), false),
        // 24 Nov 2026: the cloud key takes the voice only when the person said so.
        _ => ("local".into(), false),
    }
}
fn input_selection(v: &Value) -> Value {
    let mut result = json!({"modelId":v["chatModelId"].as_str().unwrap_or("")});
    if let Some(route) = v["route"].as_str().filter(|s| !s.trim().is_empty()) {
        let fallback = match &v["fallback"] {
            Value::Bool(v) => *v,
            Value::String(s) if s == "1" || s == "true" => true,
            _ => false,
        };
        result["route"] = json!(route);
        result["cloudFallback"] = json!(fallback);
        result["cloudFallbackTo"] = json!(super::cloud_recipient(&v["fallbackTo"]));
    } else {
        result["preference"] = json!(v["preference"].as_str().unwrap_or("auto"));
    }
    result
}
fn field<'a>(v: &'a Value, key: &str, max: usize) -> &'a str {
    v[key]
        .as_str()
        .filter(|s| s.encode_utf16().count() <= max)
        .unwrap_or("")
}
fn action(v: &Value) -> Result<(String, String)> {
    let action = field(v, "action", 64);
    let id = field(v, "modelId", 512).trim();
    if action == "stop" {
        return Ok((action.into(), String::new()));
    }
    if id.is_empty() {
        return Err(Error::new(
            400,
            "invalid-request",
            "Name the speech engine to act on.",
        ));
    }
    let token = field(v, "confirmationToken", 512);
    match action {
        "install" if token != "codevalanche-voice-model-download-confirmed" => Err(Error::new(
            400,
            "confirmation-required",
            "A speech-model download must be confirmed by the person asking for it.",
        )),
        "remove" if token != "codevalanche-voice-model-remove-confirmed" => Err(Error::new(
            400,
            "confirmation-required",
            "Removing a speech model must be confirmed by the person asking for it.",
        )),
        "install" | "remove" | "cancel" | "activate" | "prewarm" => Ok((action.into(), id.into())),
        _ => Err(Error::new(
            400,
            "unknown-action",
            format!("\"{action}\" is not something Codevalanche can do to a speech engine."),
        )),
    }
}
pub(super) fn handle(
    host: &EngineHost,
    ctx: &Context,
    request: &Request<'_>,
    signal: &AtomicBool,
    owners: &VoiceOwners<'_>,
    operation: &Operation,
) -> Result<Response> {
    if request.method == "GET" {
        let mut raw = json!({});
        for (k, v) in request.query {
            raw[k] = json!(v);
        }
        return EngineGet::Status(serde_json::from_value(
            host.effective_status_with_start(
                ctx,
                &input_selection(&raw),
                false,
                signal,
                owners,
            )?,
        )?).send(200);
    }
    if request.method != "POST" {
        return EnginePost::Method(Failure::new("Method not allowed.")).send(405);
    }
    let body: Value = serde_json::from_slice(request.body).unwrap_or(Value::Null);
    let applied = action(&body).and_then(|(action, id)| match action.as_str() {
        "install" => jobs::install(host, &id),
        "cancel" => {
            host.inner.jobs.lock().unwrap_or_else(|e| e.into_inner()).cancel_or_dismiss(&id);
            Ok(())
        }
        "remove" => {
            if host.inner.process.running().is_some_and(|r| r.model_id == id) { host.stop(true)?; }
            if host.inner.jobs.lock().unwrap_or_else(|e| e.into_inner()).active(&id) {
                let v = host.inner.models.variant(&id)?;
                return Err(refusal("install-busy", format!("{} is downloading right now. Cancel the download before removing it.", v.label)));
            }
            let _publication = host.admit_child(Some(operation))?;
            host.inner.models.remove(&id)?;
            host.inner.jobs.lock().unwrap_or_else(|e| e.into_inner()).cancel_or_dismiss(&id);
            Ok(())
        }
        "activate" | "prewarm" => {
            if let Some(r) = host.inner.process.running() {
                if r.model_id == id {
                    if action == "prewarm" { return Ok(()); }
                } else { host.stop(true)?; }
            }
            match host.ensure_running(Some(&id), signal)? {
                Residency::Running(_) => {
                    if action == "activate" { host.select_live(&id, operation)?; }
                    Ok(())
                }
                Residency::External(_) => Err(refusal("engine-unavailable", if action == "activate" {"A custom speech endpoint is configured on this machine. Remove it before selecting a managed speech engine."} else {"A custom speech endpoint is configured on this machine. Codevalanche does not start or stop it."})),
                Residency::Refused { code, message } => Err(refusal(if code == "no-model" {"not-installed"} else if code == "no-binary" {"engine-unavailable"} else {"engine-start-failed"}, message)),
                _ => Err(refusal("engine-start-failed", "The speech engine did not start.")),
            }
        }
        "stop" => {
            if host.lease_count((host.inner.config.clock)()) > 0 { return Err(refusal("engine-busy", "The speech engine is in use right now. It will unload when the work finishes.")); }
            if host.inner.config.operator_target.as_ref().is_some_and(|target| process::validate_operator(&target.base_url).is_ok()) { return Err(refusal("engine-unavailable", "A custom speech endpoint is configured on this machine. Codevalanche does not start or stop it.")); }
            host.stop(false)
        }
        _ => unreachable!(),
    });
    if let Err(error) = applied {
        let known = is_install_refusal(&error.code)
            || [
                "invalid-request",
                "confirmation-required",
                "unknown-action",
                "native_host_stopped",
            ]
            .contains(&error.code.as_str());
        return EnginePost::Failed(ActionFailure {
            ok: Flag, error: error.message,
            reason: if known { error.code } else { "action-failed".into() },
        }).send(if known { error.status } else { 500 });
    }
    EnginePost::Status(serde_json::from_value(
        host.effective_status_with_start(ctx, &input_selection(&body), true, signal, owners)?,
    )?).send(200)
}

#[cfg(test)]
mod cloud_fallback_default_tests {
    use super::*;

    // Maintainer, 24 Nov 2026: a cloud key takes the voice only when the person
    // said so. Nothing that leaves the fallback unsaid may turn it on.
    #[test]
    fn the_cloud_fallback_is_off_unless_it_is_asked_for() {
        assert_eq!(selection(&json!({"route":"local"})), ("local".to_owned(), false));
        assert_eq!(selection(&json!({"preference":"auto"})), ("local".to_owned(), false));
        assert_eq!(selection(&json!({})), ("local".to_owned(), false));
        assert_eq!(selection(&json!({"route":"local","cloudFallback":true})), ("local".to_owned(), true));
        // A cloud route is already the cloud: it never "falls back".
        assert_eq!(selection(&json!({"route":"groq","cloudFallback":true})), ("groq".to_owned(), false));
        assert_eq!(input_selection(&json!({"route":"local"}))["cloudFallback"], false);
        assert_eq!(input_selection(&json!({"route":"local","fallback":"yes"}))["cloudFallback"], false);
        assert_eq!(input_selection(&json!({"route":"local","fallback":"1"}))["cloudFallback"], true);
        assert_eq!(input_selection(&json!({"route":"local","fallback":true}))["cloudFallback"], true);
    }

    // 24 Nov 2026: the acceptance names one provider; the request carries it
    // and anything else reads as "no provider named".
    #[test]
    fn the_accepted_provider_travels_with_the_request() {
        assert_eq!(input_selection(&json!({"route":"local","fallback":"1","fallbackTo":"openai"}))["cloudFallbackTo"], "openai");
        assert_eq!(input_selection(&json!({"route":"local","fallback":"1","fallbackTo":" groq "}))["cloudFallbackTo"], "groq");
        assert!(input_selection(&json!({"route":"local","fallback":"1"}))["cloudFallbackTo"].is_null());
        assert!(input_selection(&json!({"route":"local","fallback":"1","fallbackTo":"anthropic"}))["cloudFallbackTo"].is_null());
        assert!(input_selection(&json!({"route":"local","fallback":"1","fallbackTo":true}))["cloudFallbackTo"].is_null());
    }
}
