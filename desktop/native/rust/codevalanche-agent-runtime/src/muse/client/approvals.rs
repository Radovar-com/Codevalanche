//! Muse approvals are tied to the exact tool call and requirement revision.
use super::{command_id, identifier, is_safe_integer, object, Approval, Client, Kind, Micro, Out};
use serde_json::{json, Map, Value};
use std::{collections::HashSet, time::Instant};

/// `a === b` for the values a frame can carry (objects are never identical).
fn strict_eq(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(Value::Object(_) | Value::Array(_)), _) | (_, Some(Value::Object(_) | Value::Array(_))) => false,
        (Some(Value::Number(x)), Some(Value::Number(y))) => x.as_f64() == y.as_f64(),
        (Some(x), Some(y)) => x == y,
        _ => false,
    }
}
/// `JSON.stringify(v)`, with `undefined` for an absent value.
fn stringify(value: Option<&Value>) -> Option<String> {
    value.map(Value::to_string)
}
impl Approval {
    /// A card can be withdrawn before the server considers the approval terminal.
    pub(super) fn withdraw(&mut self, out: &mut Vec<Out>) {
        self.deadline = None;
        if !self.aborted {
            self.aborted = true;
            out.push(Out::Withdraw(self.seq));
        }
    }

    pub(super) fn resolve(&mut self, out: &mut Vec<Out>) {
        self.withdraw(out);
        self.terminal = true;
    }
}

impl Client {
    fn requirement(value: &Value, approval: &Value) -> Option<f64> {
        (object(value) && value["approvalId"] == *approval).then(|| is_safe_integer(&value["sourceIndex"])).flatten().filter(|n| *n >= 0.0)
    }
    fn choices_valid(value: &Value) -> bool {
        let Some(choices) = value.as_array().filter(|c| !c.is_empty() && c.len() <= 128) else { return false };
        const DECISIONS: [&str; 7] = ["approved", "approvedForSession", "approvedPolicyAmendment", "denied", "deniedPolicyAmendment", "timedOut", "abort"];
        const SCOPES: [&str; 3] = ["once", "session", "localPersistent"];
        choices.iter().all(|c| object(c) && identifier(&c["choiceId"]).is_some() && c["decision"].as_str().is_some_and(|d| DECISIONS.contains(&d)) && c["scope"].as_str().is_some_and(|s| SCOPES.contains(&s)))
            && choices.iter().filter_map(|c| c["choiceId"].as_str()).collect::<HashSet<_>>().len() == choices.len()
    }
    pub(super) fn approval_request(&mut self, params: &Value) {
        let now = Instant::now();
        let Some(run) = self.active.as_mut() else { return };
        let approval_id = params["approvalId"].clone();
        let Some(index) = Self::requirement(&params["currentRequirementId"], &approval_id) else { return };
        if run.aborted
            || params["sessionId"] != run.session_id.as_str()
            || run.turn_id.as_deref().is_none_or(|t| params["turnId"] != t)
            || identifier(&approval_id).is_none()
            || identifier(&params["itemId"]).is_none()
            || !Self::choices_valid(&params["availableChoices"])
        {
            return;
        }
        let approval = approval_id.as_str().unwrap_or_default().to_owned();
        if run.revoked.contains(&approval) {
            return;
        }
        let Some(tool) = run.items.get(params["itemId"].as_str().unwrap_or_default()) else { return };
        if tool["kind"] != "toolCall" || !strict_eq(tool.get("callId"), params.get("toolCallId")) || !strict_eq(tool.get("tool"), params.get("toolName")) || !strict_eq(tool.get("args"), params.get("rawArgs")) || !strict_eq(tool.get("approvalId"), params.get("approvalId")) {
            return;
        }
        if run.approvals.get(&approval).is_some_and(|p| p.terminal || p.index >= index) {
            return;
        }
        if let Some(previous) = run.approvals.get_mut(&approval) {
            previous.withdraw(&mut self.out);
        }
        if run.approvals.len() >= 1024 {
            self.close("msp_approval_limit");
            return;
        }
        let seq = self.next_seq();
        let timeout = self.timeout;
        let run = self.active.as_mut().expect("active");
        let run_seq = run.seq;
        run.approvals.insert(approval.clone(), Approval { seq, request: params.clone(), index, aborted: false, deadline: Some(now + timeout), deciding: false, terminal: false, pending_update: None });
        self.micro.push_back(Micro::AskApproval { run: run_seq, approval, seq });
    }
    pub(super) fn update_approval(&mut self, params: &Value) {
        let Some(run) = self.active.as_mut() else { return };
        let Some(approval) = identifier(&params["approvalId"]).map(str::to_owned) else { return };
        if run.revoked.contains(&approval) {
            return;
        }
        let Some(previous) = run.approvals.get_mut(&approval) else { return };
        if previous.terminal {
            return;
        }
        if object(&params["change"]) && params["change"]["kind"] == "alreadyTerminal" {
            previous.resolve(&mut self.out);
            run.revoked.insert(approval);
            return;
        }
        let index = Self::requirement(&params["currentRequirementId"], &params["approvalId"]);
        let Some(index) = index.filter(|_| Self::choices_valid(&params["availableChoices"])) else {
            previous.resolve(&mut self.out);
            run.revoked.insert(approval);
            let _ = self.cancel_inner(Instant::now());
            return;
        };
        if index < previous.index {
            return;
        }
        let same_stage = index == previous.index;
        if same_stage && stringify(params.get("availableChoices")) == stringify(previous.request.get("availableChoices")) && stringify(params.get("subject")) == stringify(previous.request.get("subject")) {
            return;
        }
        if previous.deciding {
            previous.pending_update = Some(params.clone());
            return;
        }
        let mut merged = previous.request.clone();
        if let (Some(map), Some(extra)) = (merged.as_object_mut(), params.as_object()) {
            map.extend(extra.clone());
        }
        if same_stage {
            previous.withdraw(&mut self.out);
            run.approvals.remove(&approval);
        }
        self.approval_request(&merged);
    }
    /// `submit(decision)`: the person's (or the owner's) choice for an approval the client asked about.
    pub fn approval_decided(&mut self, key: u64, decision: Option<(String, Option<String>)>) {
        let now = Instant::now();
        self.decide(key, decision, now);
        self.drain();
    }
    fn decide(&mut self, key: u64, decision: Option<(String, Option<String>)>, now: Instant) {
        let Some(run) = self.active.as_mut().filter(|r| !r.aborted) else { return };
        let Some((approval, value)) = run.approvals.iter_mut().find(|(_, a)| a.seq == key && !a.aborted && !a.terminal).map(|(k, v)| (k.clone(), v)) else { return };
        let offered = value.request["availableChoices"].as_array().cloned().unwrap_or_default();
        let mut chosen = decision.as_ref().and_then(|(id, _)| offered.iter().find(|c| c["choiceId"] == id.as_str())).cloned();
        let mut feedback = decision.as_ref().and_then(|(_, f)| f.clone()).filter(|f| f.encode_utf16().count() <= 65536);
        if chosen.is_none() || feedback.is_some() && chosen.as_ref().is_some_and(|c| c["acceptsFeedback"] != true) {
            chosen = offered.iter().find(|c| c["decision"] == "denied").or_else(|| offered.iter().find(|c| c["decision"] == "abort")).cloned();
            feedback = None;
        }
        let Some(chosen) = chosen else {
            let _ = self.cancel_inner(now);
            return;
        };
        value.deciding = true;
        let (run_seq, session) = (run.seq, run.session_id.clone());
        let requirement = value.request["currentRequirementId"].clone();
        let command = command_id();
        let mut params = Map::new();
        params.insert("sessionId".into(), json!(session));
        params.insert("commandId".into(), json!(command));
        params.insert("approvalId".into(), json!(approval));
        params.insert("requirementId".into(), requirement);
        params.insert("choiceId".into(), chosen["choiceId"].clone());
        if let Some(feedback) = feedback {
            params.insert("feedback".into(), json!(feedback));
        }
        if let Err(failure) = self.call_out("approval/decide", Value::Object(params), command, Kind::Decide { run: run_seq, approval: approval.clone(), seq: key }, now) {
            self.micro.push_back(Micro::DecideAck { run: run_seq, approval, seq: key, result: Err(failure) });
        }
    }
}
