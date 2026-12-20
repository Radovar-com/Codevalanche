//! The provider request record a run's tool call journals (split out of
//! execution.rs).
use super::*;

impl NativeRuntime {
    pub(crate) fn run_incident_id(&self, id: &str) -> Option<String> {
        let window = self.store.read_window_for_wire(id, 0, 1).ok()??;
        let first = window.events.first()?;
        if first.value["kind"] != "run.started" {
            return None;
        }
        super::turn_start_trace::incident_id(&first.value["payload"]["incidentId"]).map(str::to_owned)
    }

    pub(super) fn provider_request_record(&self, id: &str, tool: &Value) -> AgentResult<Value> {
        let request = self.provider_request(id, tool)?;
        let state = self.state_unchecked(id)?;
        let state = state.logic_view();
        let mut record = json!({"providerId":request.provider_id,"capabilityId":request.capability_id,"input":request.input,"runId":id,"workspace":state["workspace"]});
        if !state["correlationId"].is_null() {
            record["correlationId"] = state["correlationId"].clone();
        }
        if !state["goal"].is_null() {
            record["goal"] = state["goal"].clone();
        }
        if !request.operation.is_null() {
            record["operation"] = request.operation;
        }
        if !request.policy_context.is_null() {
            record["policyContext"] = request.policy_context;
        }
        if let Some(resume) = request.user_question_resume {
            record["userQuestionResume"] = resume;
        }
        if matches!(
            request.capability_id.as_str(),
            "fs.write_file" | "fs.edit_file" | "terminal.exec" | "mcp.call"
        ) || tool.get("_questionResume").is_some()
        {
            let required = super::policy::requirement(&request.capability_id);
            if super::policy::permitted(state, tool, &self.store.read_run(id)?) {
                record["verifiedPermission"] = json!({"verified":true,"capabilityId":request.capability_id,"scopes":if request.capability_id=="external_agent.run"{json!([])}else{json!([required["scope"]])}});
            }
        }
        Ok(record)
    }
}
