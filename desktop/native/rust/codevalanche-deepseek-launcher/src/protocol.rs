use crate::DeepseekProjection;
use codevalanche_acp_client::{AcpClient, AcpConfig, AcpError, AcpEvent};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

pub struct DeepseekProtocol {
    acp: AcpClient,
    projection: DeepseekProjection,
    permissions: HashMap<String, Value>,
}
impl DeepseekProtocol {
    pub fn new(run_id: Option<&str>) -> Self {
        Self {
            acp: AcpClient::with_legacy_ingress(AcpConfig::default()),
            projection: DeepseekProjection::new(run_id),
            permissions: HashMap::new(),
        }
    }
    pub fn request(&mut self, method: &str, params: Value) -> Result<Value, AcpError> {
        self.acp.request(method, params)
    }
    pub fn request_with_timeout(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, AcpError> {
        self.acp.request_with_timeout(method, params, timeout)
    }
    pub fn feed(&mut self, bytes: &[u8]) -> Result<Vec<Value>, AcpError> {
        let events = match self.acp.feed(bytes) {
            Ok(events) => events,
            Err(error) => {
                self.fail(&error.code);
                return Err(error);
            }
        };
        let mut ids: std::collections::HashSet<String> = self.permissions.keys().cloned().collect();
        for event in &events {
            if let AcpEvent::PermissionRequest { id, .. } = event {
                if !ids.insert(permission_key(id)) {
                    self.fail("deepseek_harness_duplicate_permission");
                    return Err(AcpError {
                        code: "deepseek_harness_duplicate_permission".into(),
                        message: "A pending permission ID was reused.".into(),
                    });
                }
            }
        }
        Ok(self.project(events))
    }
    fn project(&mut self, events: Vec<AcpEvent>) -> Vec<Value> {
        let mut output = Vec::new();
        let mut settled = Vec::new();
        for event in events {
            match event {
                AcpEvent::SessionUpdate { params, .. } => {
                    output.extend(self.projection.update(&params))
                }
                AcpEvent::PermissionRequest { id, params, .. } => {
                    output.extend(self.projection.rest());
                    let question = self.projection.permission(&params);
                    self.permissions.insert(permission_key(&id), params.clone());
                    output.push(
                        json!({"kind":"permission","id":id,"params":params,"question":question}),
                    );
                }
                AcpEvent::Response {
                    id, method, result, ..
                } => settled.push(json!({"kind":"result","id":id,"method":method,"result":result})),
                AcpEvent::ErrorResponse { id, method, error, .. } => {
                    settled.push(json!({"kind":"error","id":id,"method":method,"code":"rpc_error","error":error}))
                }
                AcpEvent::RequestFailed { id, method, error } => settled
                    .push(json!({"kind":"error","id":id,"method":method,"code":error.message})),
                _ => {}
            }
        }
        if !settled.is_empty() {
            output.extend(self.projection.rest());
        }
        // The TypeScript client resolves promises after the complete ingress chunk.
        output.extend(settled);
        output
    }
    pub fn decide(&mut self, id: &Value, decision: &str) -> Result<Value, String> {
        if !["allow_once", "allow_session", "deny", "throw"].contains(&decision) {
            return Err("deepseek_harness_permission_decision_invalid".into());
        }
        let params = self
            .permissions
            .remove(&permission_key(id))
            .ok_or("deepseek_harness_permission_not_pending")?;
        Ok(deepseek_permission_response(id, &params, decision))
    }
    pub fn fail(&mut self, reason: &str) -> Vec<Value> {
        self.permissions.clear();
        let events = self.acp.fail_all(reason);
        self.project(events)
    }
    pub fn expire(&mut self, now: Instant) -> Vec<Value> {
        let events = self.acp.expire_timeouts(now);
        self.project(events)
    }
    pub fn finish(&mut self) -> Result<Vec<Value>, AcpError> {
        self.permissions.clear();
        let events = self.acp.finish()?;
        Ok(self.project(events))
    }
    pub fn assistant_text(&self) -> &str {
        self.projection.assistant_text()
    }
    pub fn permission_count(&self) -> usize {
        self.projection.permission_count()
    }
}

fn permission_key(id: &Value) -> String {
    if let Some(number) = id.as_f64() {
        let number = if number == 0.0 { 0.0 } else { number };
        format!("number:{:016x}", number.to_bits())
    } else {
        format!("json:{id}")
    }
}

/// Preserves the existing DeepSeek adapter's ordered option matching.
/// Other ACP callers use the stricter typed builder in `codevalanche-acp-client`.
pub fn deepseek_permission_response(id: &Value, params: &Value, decision: &str) -> Value {
    let options = params["options"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let label = |option: &Value| {
        format!(
            "{} {}",
            option["optionId"].as_str().unwrap_or(""),
            option["kind"].as_str().unwrap_or("")
        )
        .to_lowercase()
    };
    let once = |value: &str, verb: &str| {
        [
            format!("{verb}once"),
            format!("{verb}_once"),
            format!("{verb}-once"),
        ]
        .iter()
        .any(|word| value.contains(word))
    };
    let selected = if !["allow_once", "allow_session"].contains(&decision) {
        options
            .iter()
            .find(|option| {
                let value = label(option);
                once(&value, "reject") || once(&value, "deny")
            })
            .or_else(|| {
                options.iter().find(|option| {
                    let value = label(option);
                    value.contains("reject") || value.contains("deny")
                })
            })
    } else {
        options
            .iter()
            .find(|option| once(&label(option), "allow"))
            .or_else(|| {
                options
                    .iter()
                    .find(|option| crate::trim_js(&label(option)) == "allow")
            })
    };
    let result = match selected
        .and_then(|option| option["optionId"].as_str())
        .filter(|id| !id.is_empty())
    {
        Some(option_id) => json!({"outcome":{"outcome":"selected","optionId":option_id}}),
        None => json!({"outcome":{"outcome":"cancelled"}}),
    };
    json!({"jsonrpc":"2.0","id":id,"result":result})
}
