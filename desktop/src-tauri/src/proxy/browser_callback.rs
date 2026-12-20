use super::*;

/// Browser waits cannot consume the capacity needed to cancel an operation.
pub(super) const BROWSER_HANDOFF_CONCURRENCY: usize = 4;
pub(super) const BROWSER_HANDOFF_CONTROL_CONCURRENCY: usize = 2;

#[derive(Clone, Copy)]
enum CallbackResourceLane {
    Lifecycle,
    BrowserWait,
    BrowserControl,
}
/// This untrusted hint chooses only a bounded worker quota. The control handler
/// still verifies the exact body signature and current producer generation.
fn callback_resource_lane(body: &[u8]) -> CallbackResourceLane {
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(body) else {
        return CallbackResourceLane::Lifecycle;
    };
    if value.get("action").and_then(serde_json::Value::as_str) != Some("browserHandoff") {
        return CallbackResourceLane::Lifecycle;
    }
    let request = &value["request"];
    if request["kind"] == "launch"
        || (request["kind"] == "previewCommand"
            && matches!(
                request["payload"]["action"].as_str(),
                Some("cancel" | "dispose" | "human_control")
            ))
    {
        CallbackResourceLane::BrowserControl
    } else {
        CallbackResourceLane::BrowserWait
    }
}
pub(super) async fn serve(
    request: Request<Incoming>,
    context: Arc<ProxyContext>,
) -> Result<Response<ProxyBody>, Infallible> {
    // An early refusal still reads the (bounded) body first: closing with
    // request bytes unread sends a TCP reset, and Windows then discards the
    // answer already queued for the caller (WSAECONNABORTED/WSAECONNRESET).
    let Some(control) = backend_lifecycle(&context.proxy_origin) else {
        drain_lifecycle_body(request.into_body()).await;
        return Ok(private_lifecycle_refusal(
            StatusCode::SERVICE_UNAVAILABLE,
            "backend_lifecycle_not_ready",
        ));
    };
    let Ok(admission_permit) = context.lifecycle_concurrency.clone().try_acquire_owned() else {
        drain_lifecycle_body(request.into_body()).await;
        return Ok(private_lifecycle_refusal(
            StatusCode::SERVICE_UNAVAILABLE,
            "backend_lifecycle_busy",
        ));
    };
    let (parts, body) = request.into_parts();
    let collected = tokio::time::timeout(
        Duration::from_secs(2),
        http_body_util::Limited::new(body, MAX_BROWSER_WIRE_BODY_BYTES).collect(),
    )
    .await;
    let body = match collected {
        Ok(Ok(body)) => body.to_bytes(),
        Ok(Err(_)) => {
            return Ok(private_lifecycle_refusal(
                StatusCode::PAYLOAD_TOO_LARGE,
                "backend_lifecycle_body_invalid",
            ))
        }
        Err(_) => {
            return Ok(private_lifecycle_refusal(
                StatusCode::REQUEST_TIMEOUT,
                "backend_lifecycle_body_timeout",
            ))
        }
    };
    let worker_permit = match callback_resource_lane(&body) {
        CallbackResourceLane::Lifecycle => admission_permit,
        lane => {
            let quota = match lane {
                CallbackResourceLane::BrowserControl => {
                    &context.browser_handoff_control_concurrency
                }
                _ => &context.browser_handoff_concurrency,
            };
            let Ok(permit) = quota.clone().try_acquire_owned() else {
                return Ok(private_lifecycle_refusal(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "backend_lifecycle_busy",
                ));
            };
            // Body admission remains bounded by the original shared quota;
            // a held browser worker no longer occupies that control lane.
            drop(admission_permit);
            permit
        }
    };
    // OS creation/owned-job cleanup may block. Retain this lane's permit
    // with the worker so disconnecting cannot exceed the concurrency bound.
    let completed = tokio::task::spawn_blocking(move || {
        let _active_request = worker_permit;
        let path = parts.uri.path_and_query().map(|p| p.as_str()).unwrap_or("");
        let (status, response) = control.handle(parts.method.as_str(), path, &parts.headers, &body);
        let response_body = if matches!(
            callback_resource_lane(&body),
            CallbackResourceLane::Lifecycle
        ) {
            response.to_string()
        } else {
            browser_handoff::response_body(&response)
        };
        let signature = control
            .sign_response(status, &body, response_body.as_bytes())
            .unwrap_or_default();
        (status, response_body, signature)
    })
    .await;
    let Ok((status, response_body, signature)) = completed else {
        return Ok(private_lifecycle_refusal(
            StatusCode::SERVICE_UNAVAILABLE,
            "backend_lifecycle_worker_unknown",
        ));
    };
    Ok(Response::builder()
        .status(status)
        .header(
            crate::commands::authorities::backend_lifecycle_control::RESPONSE_SIGNATURE_HEADER,
            signature,
        )
        .header("content-type", "application/json")
        .header(CACHE_CONTROL, "no-store")
        .body(full_body(response_body))
        .expect("bounded private response"))
}
