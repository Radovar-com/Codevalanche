//! Opt-in encoding of a complete native HTTP success without escaping its JSON
//! body a second time. All ordinary requests and errors keep their Serde wire.
use codevalanche_host_api::response::ResponseOutcome;
use codevalanche_host_api::{HostResponse, ResponseEnvelope};
use serde_json::Value;

fn success_body(response: &Value) -> Option<&str> {
    if response.get("status").and_then(Value::as_u64) != Some(200)
        || response.get("noStore").and_then(Value::as_bool) != Some(true)
    {
        return None;
    }
    response
        .get("bodyJson")?
        .as_str()
        .filter(|body| body.starts_with("{\"ok\":true,") && body.ends_with('}'))
}

/// Set the transport marker only on eligible successes, leaving errors exact.
pub fn opt_in(mut response: Value, requested: bool) -> Value {
    if requested && success_body(&response).is_some() {
        response["rawBody"] = Value::Bool(true);
    }
    response
}

pub fn serialize(envelope: &ResponseEnvelope) -> serde_json::Result<String> {
    if let ResponseOutcome::Ok {
        response: HostResponse::StudioAppUiState { response },
    } = &envelope.outcome
    {
        if response.get("rawBody").and_then(Value::as_bool) == Some(true) {
            if let Some(body) = success_body(response) {
                use std::fmt::Write;
                let mut line = String::with_capacity(body.len() + 100);
                write!(&mut line, "{{\"id\":{},\"status\":\"ok\",\"result\":\"studioAppUiStateRaw\",\"bodyBytes\":{},\"body\":", envelope.id.0, body.len()).expect("String writing cannot fail");
                line.push_str(body);
                line.push('}');
                return Ok(line);
            }
        }
    }
    serde_json::to_string(envelope)
}

#[cfg(test)]
mod tests {
    use super::*;
    use codevalanche_host_api::{RequestId, WireError};
    use serde_json::json;

    #[test]
    fn raw_success_preserves_exact_body_and_counts_utf8_bytes() {
        let body = "{\"ok\":true,\"document\":{\"text\":\"© 🧊\\n\\t\\u0000\\ud800|\\udfff\"}}";
        let response = opt_in(
            json!({ "status": 200, "noStore": true, "bodyJson": body }),
            true,
        );
        let line = serialize(&ResponseEnvelope::ok(
            RequestId(12),
            HostResponse::StudioAppUiState { response },
        ))
        .unwrap();
        assert_eq!(line, format!("{{\"id\":12,\"status\":\"ok\",\"result\":\"studioAppUiStateRaw\",\"bodyBytes\":{},\"body\":{body}}}", body.len()));
        assert!(!line.contains('\n'));
        assert!(!line.contains('\r'));
        assert!(line.contains("\\ud800|\\udfff"));
        assert!(body.len() > body.chars().count());
    }

    #[test]
    fn default_and_error_responses_retain_the_exact_ordinary_serde_wire() {
        let body = "{\"ok\":true,\"document\":{}}";
        let success = json!({ "status": 200, "noStore": true, "bodyJson": body });
        assert_eq!(opt_in(success.clone(), false), success);
        for payload in [
            success,
            json!({ "status": 400, "noStore": true, "bodyJson": "{\"ok\":false}" }),
            json!({ "status": 500, "noStore": false, "bodyJson": "{\"ok\":false}" }),
        ] {
            let requested = payload["status"] != 200;
            assert_eq!(opt_in(payload.clone(), requested), payload);
            let envelope = ResponseEnvelope::ok(
                RequestId(3),
                HostResponse::StudioAppUiState { response: payload },
            );
            assert_eq!(
                serialize(&envelope).unwrap(),
                serde_json::to_string(&envelope).unwrap()
            );
        }
        let refusal = ResponseEnvelope::err(RequestId(3), WireError::unknown_request("future"));
        assert_eq!(
            serialize(&refusal).unwrap(),
            serde_json::to_string(&refusal).unwrap()
        );
    }

    #[test]
    fn raw_encoding_requires_the_specific_domain_and_success_shape() {
        for payload in [
            json!({ "status": 200, "noStore": false, "bodyJson": "{\"ok\":true,\"x\":1}", "rawBody": true }),
            json!({ "status": 400, "noStore": true, "bodyJson": "{\"ok\":true,\"x\":1}", "rawBody": true }),
            json!({ "status": 200, "noStore": true, "bodyJson": "{\"ok\":false,\"x\":1}", "rawBody": true }),
        ] {
            let envelope = ResponseEnvelope::ok(
                RequestId(3),
                HostResponse::StudioAppUiState { response: payload },
            );
            assert_eq!(
                serialize(&envelope).unwrap(),
                serde_json::to_string(&envelope).unwrap()
            );
        }
        let envelope = ResponseEnvelope::ok(
            RequestId(3),
            HostResponse::DesktopFeatureFlags {
                response: json!({ "status": 200, "noStore": true, "bodyJson": "{\"ok\":true,\"x\":1}", "rawBody": true }),
            },
        );
        assert_eq!(
            serialize(&envelope).unwrap(),
            serde_json::to_string(&envelope).unwrap()
        );
    }
}
