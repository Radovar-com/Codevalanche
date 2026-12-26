use super::*;

/// `isPermanentClaudeCliTransportStatus`: a 4xx other than 408/409/425/429.
pub fn is_permanent_transport_status(status: Option<u64>) -> bool {
    status.is_some_and(|s| (400..500).contains(&s) && ![408, 409, 425, 429].contains(&s))
}
/// Sabotage probe 2 (27 Nov 2026): with the network cut, Claude Code retries
/// as `{"subtype":"api_retry","error_status":null,"error":"unknown"}`. A retry
/// with no status and no code whose words are that, the no-detail line, or a
/// socket failure is a connection that dropped.
fn is_connection_loss(reason: &str) -> bool {
    let reason = reason.trim();
    if reason.eq_ignore_ascii_case("unknown") || reason == "The harness reported a transport error with no detail." {
        return true;
    }
    let lower = reason.to_ascii_lowercase();
    ["connection error", "connection refused", "connection reset", "connection closed", "connection lost", "network",
     "econnreset", "econnrefused", "econnaborted", "etimedout", "enotfound", "eai_again", "socket hang up", "fetch failed"]
        .iter()
        .any(|needle| lower.contains(needle))
}
pub(super) fn engine_usage(usage: &Value) -> Option<Value> {
    let u = &usage["codevalanche"];
    if !u.is_object()
        || ["promptTokens", "promptMs", "predictedTokens", "predictedMs"]
            .iter()
            .any(|k| u[k].as_u64().is_none_or(|v| v > 9_007_199_254_740_991))
        || positive(&u["predictedTokens"]).is_none()
        || positive(&u["predictedMs"]).is_none()
    {
        return None;
    }
    Some(
        json!({"promptTokens":u["promptTokens"],"promptMs":u["promptMs"],"predictedTokens":u["predictedTokens"],"predictedMs":u["predictedMs"]}),
    )
}
impl Collector {
    pub(super) fn emit_transport(&mut self, e: &Value, terminal: bool) {
        let first = |values: Vec<&Value>| {
            values.into_iter().find_map(|v| {
                v.as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
            })
        };
        let status = [
            &e["status"],
            &e["statusCode"],
            &e["status_code"],
            &e["error_status"],
            &e["api_error_status"],
            &e["error"]["status"],
            &e["error"]["statusCode"],
        ]
        .into_iter()
        .find_map(positive);
        let errors = e["errors"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|v| {
                        if v.is_string() {
                            first(vec![v])
                        } else {
                            first(vec![&v["message"], &v["error"], &v["detail"], &v["reason"]])
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default();
        let raw = first(vec![
            &e["message"],
            &e["error"]["message"],
            &e["error"]["error"]["message"],
            &e["error"],
            &e["result"],
            &json!(errors),
        ])
        .unwrap_or_default();
        let declared = first(vec![
            &e["code"],
            &e["api_error_code"],
            &e["error"]["code"],
            &e["error"]["type"],
            &e["error"]["error"]["code"],
            &e["error"]["error"]["type"],
        ]);
        let embedded = regex::Regex::new(
            r#"(?:^|[\s"'{])(codevalanche_[a-z0-9_]+|context_window_exceeded|slot_queue_full)"#,
        )
        .unwrap()
        .captures(&raw)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_owned());
        let code = embedded
            .clone()
            .or_else(|| declared.filter(|s| s.len() <= 120));
        // The managed facade's body cap is separate from the model's token window.
        let too_large = self.options["localEngine"].is_object()
            && (status == Some(413)
                || (status.is_none() && code.as_deref() == Some("request_too_large")
                    && raw == "request body exceeds the 8MiB limit"));
        let code = if too_large { Some("request_too_large".to_owned()) } else { code };
        if terminal && too_large && self.failure.is_some()
            && !self.session_conflict && self.identity_failure.is_null() && self.model_failure.is_none()
        {
            self.failure = Some("request_too_large".into());
        }
        let reason = if let Some(status) = status {
            if raw.is_empty() {
                format!("HTTP {status}")
            } else {
                format!("HTTP {status} · {raw}")
            }
        } else {
            raw
        };
        if terminal
            && !too_large
            && status.is_none()
            && embedded.is_none()
            && e.get("subtype").is_some()
            && !e["subtype"].is_null()
            && e["subtype"] != "success"
        {
            return;
        }
        let reason = if reason.is_empty() {
            if terminal {
                return;
            } else {
                "The harness reported a transport error with no detail.".into()
            }
        } else {
            reason
        };
        let attempt = [&e["attempt"], &e["retry"], &e["attempt_number"]]
            .into_iter()
            .find_map(positive);
        let max = [&e["max_retries"], &e["maxRetries"]]
            .into_iter()
            .find_map(positive);
        let delay = e["retry_delay_ms"]
            .as_u64()
            .filter(|v| *v <= 9_007_199_254_740_991);
        let provider = self.options["providerLabel"]
            .as_str()
            .map(|s| s.split_whitespace().collect::<Vec<_>>().join(" "))
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(60).collect::<String>());
        if !terminal {
            if status.is_none() && code.is_none() && is_connection_loss(&reason) {
                let now = (self.clock)();
                self.connection_lost_since_ms.get_or_insert(now);
            } else {
                self.connection_lost_since_ms = None;
            }
            let permanent = too_large || code.as_deref() == Some("slot_queue_full") || is_permanent_transport_status(status);
            self.transport_frames.push(json!({"attempt":attempt,"status":status,"code":code,"reason":redact_sessions(&redaction::diagnostic(&reason),&self.known),"permanent":permanent}));
        }
        self.stdout(json!({"format":"codevalanche.harness_transport_error.v1","source":"claude_cli","retryable":!terminal&&!too_large&&code.as_deref()!=Some("slot_queue_full")&&e["willRetry"]!=false&&e["will_retry"]!=false,"attempt":attempt,"status":status,"code":code,"reason":redact_sessions(&redaction::diagnostic(&reason),&self.known).chars().take(400).collect::<String>(),"maxAttempts":if terminal{None}else{max},"retryDelayMs":if terminal{None}else{delay},"provider":provider}));
    }
}
