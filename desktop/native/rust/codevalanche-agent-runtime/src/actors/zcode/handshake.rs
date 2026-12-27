//! Opening a native ZCode session and verifying its selected model before delivery.
use super::{Fail, Live, NativeIdentity, Step, Step_};
use crate::zcode::{contract, session};
use serde_json::{json, Value};

impl Live<'_> {
    pub(super) fn open(&mut self) -> Step_ {
        let admitted = &self.run.admitted;
        let binding = &admitted.binding;
        let workspace = json!({"workspacePath": admitted.cwd, "workspaceIdentity": binding, "workspaceKey": binding});
        let model = json!({"providerId": contract::NATIVE_PROVIDER_ID, "modelId": admitted.model_id, "options": {"reasoningLevel": self.reasoning}});
        let servers = self.run.mcp.as_ref().map(|owner| {
            let server = owner.server();
            let env: Vec<Value> = server["env"].as_object().into_iter().flatten().map(|(name, value)| json!({"name": name, "value": value})).collect();
            json!([{"name": "codevalanche_peer", "command": server["command"], "args": server["args"], "env": env, "isolation": "session"}])
        });
        let (method, mut params) = match &admitted.session_id {
            Some(id) => ("session/resume", json!({"sessionId": id, "workspace": workspace, "thoughtLevel": self.reasoning})),
            None => {
                let mut params = json!({"workspace": workspace, "model": model, "thoughtLevel": self.reasoning});
                if let Some(mode) = &admitted.mode {
                    params["mode"] = json!(mode);
                }
                params["persistence"] = json!("immediate");
                ("session/create", params)
            }
        };
        if let Some(servers) = servers {
            params["mcpServers"] = servers;
        }
        self.main(Step::Open, method, params)
    }
    /// The session is open: it is ours, and its list still holds the model asked for.
    pub(super) fn opened(&mut self, result: Value) -> Step_ {
        self.snapshot = result;
        let id = self.snapshot["session"]["sessionId"].as_str().unwrap_or_default().to_owned();
        if !session::session_id_valid(&id) || self.run.admitted.session_id.as_ref().is_some_and(|stored| *stored != id) {
            return Err(Fail::thrown("zcode_native_resume_identity_mismatch"));
        }
        self.inbox.set_identity(NativeIdentity::Acp { session_id: id.clone() });
        self.session_id = Some(id.clone());
        // ZCode 0.18 gives its list only here; what it reads back later is a summary.
        if let Some(extra) = self.run.admitted.extra_model().filter(|_| self.run.admitted.listed()) {
            if !contract::confirms_offer(&self.snapshot, extra, self.reasoning) {
                return Err(Fail::thrown("zcode_native_selection_mismatch"));
            }
        }
        if self.run.admitted.session_id.is_some() {
            let model = self.model();
            self.main(Step::SetModel, "session/setModel", json!({"sessionId": id, "model": model}))
        } else {
            self.verify()
        }
    }
    pub(super) fn model(&self) -> Value {
        json!({"providerId": contract::NATIVE_PROVIDER_ID, "modelId": self.run.admitted.model_id, "options": {"reasoningLevel": self.reasoning}})
    }

    /// The model, mode and reasoning the session reports are the ones asked for.
    pub(super) fn verify(&mut self) -> Step_ {
        let admitted = &self.run.admitted;
        let session = &self.snapshot["session"];
        if session["model"]["modelId"] != admitted.model_id.as_str()
            || session["model"]["providerId"] != contract::NATIVE_PROVIDER_ID
            || admitted.mode.as_ref().is_some_and(|mode| session["mode"] != mode.as_str())
        {
            return Err(Fail::thrown("zcode_native_selection_mismatch"));
        }
        let thought = &self.snapshot["settings"]["thoughtLevel"];
        let current = if thought["current"].is_null() { &thought["defaultLevel"] } else { &thought["current"] };
        if current != self.reasoning {
            return Err(Fail::thrown("zcode_native_reasoning_mismatch"));
        }
        if let Some(extra) = admitted.extra_model() {
            if self.step == Step::Open {
                // A create response may simply echo the request.
                let id = self.session().to_owned();
                return self.main(Step::Read, "session/read", json!({"sessionId": id}));
            }
            let confirms = if admitted.listed() { contract::confirms_selection } else { contract::confirms_extra };
            if !admitted.catalog_current()
                || !confirms(&self.snapshot, self.session(), extra, self.reasoning)
            {
                return Err(Fail::thrown("zcode_native_selection_mismatch"));
            }
            self.resources.assert_current().map_err(|e| Fail::thrown(e.code))?;
        }
        for message in self.snapshot["messages"].as_array().into_iter().flatten() {
            if let Some(id) = message["info"]["messageId"].as_str() {
                self.baseline.insert(id.to_owned());
            }
        }
        if admitted.extra.is_some() && self.turn.is_some() {
            // Keep the original transfer guard through the adopted input write.
            let _guard = self.catalog_handoff.take().ok_or_else(|| Fail::thrown("zcode_handoff_invalid"))?;
            if self.inbox.stop_requested() || self.inbox.retire_requested() {
                return Err(Fail::thrown("zcode_native_cancelled"));
            }
            let _sending = self.resources.model.hold_prompt().map_err(|e| Fail::thrown(e.code))?;
            let params = json!({"sessionId": self.session(), "inputId": self.run_id(), "content": self.prompt_text()});
            return self.main(Step::Send, "session/send", params);
        }
        session::write_session(&admitted.home, &admitted.binding, self.session()).map_err(|m| Fail::thrown(m))?;
        let params = json!({"sessionId": self.session(), "deliveryKind": "desktop-continuous", "includeSnapshot": false});
        self.main(Step::Subscribe, "session/subscribe", params)
    }
}
