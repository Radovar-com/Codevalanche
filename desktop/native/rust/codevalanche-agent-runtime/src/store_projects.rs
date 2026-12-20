//! L6a: Projects control streams in the native journal.
//!
//! Node keeps each project's control history in the agent journal as the
//! stream `project-control:<sha256(scope)>` (`codevalancheProjectsControlJournal.ts`).
//! The native owner reads them, validates them with the project-domain rules,
//! keeps them out of every run projection, and appends to them with Node's
//! masking: the record's `data` passes `redactSecretLikeStructure(data,
//! {policy:"provider"})` here and the journal's keyed `maskText` over its
//! canonical JSON in the writer (`maskCodevalancheProjectsControlEvent`).
use super::{
    ensure_valid, kernel, unknown, Admission, AgentError, AgentResult, RunIndex, RuntimeStore,
};
use codevalanche_projects_lead::{canonical, js::PROJECT_CONTROL_DATA_NOT_JSON};
use serde_json::{Map, Value};
use std::time::Duration;

pub(super) fn is_control_kind(kind: &str) -> bool {
    canonical::is_control_kind(kind)
}
/// `redactSecretLikeStructure(value, { policy: "provider" })`.
pub(crate) fn redact_structure(value: &Value) -> Value {
    match value {
        Value::String(s) => Value::String(codevalanche_agent_process::redaction::provider(s)),
        Value::Array(items) => Value::Array(items.iter().map(redact_structure).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), redact_structure(v)))
                .collect::<Map<_, _>>(),
        ),
        other => other.clone(),
    }
}
impl RuntimeStore {
    /// The committed events of one Projects control stream (Node's `store.list(streamId)`).
    /// The id of every Projects control stream in the journal, in
    /// first-seen order (Missions reads each once at boot).
    pub fn project_control_streams(&self) -> AgentResult<Vec<String>> {
        let index = self.lock()?;
        Ok(index
            .runs
            .iter()
            .map(|(id, _)| id.clone())
            .filter(|id| kernel::is_project_stream(id))
            .collect())
    }
    pub fn list_project_control(&self, stream_id: &str) -> AgentResult<Vec<Value>> {
        let mut index = self.lock()?;
        self.hydrate_history(&mut index, stream_id)?;
        Ok(index
            .positions
            .get(stream_id)
            .map(|i| index.runs[*i].1.events.clone())
            .unwrap_or_default())
    }
    /// Commits one control event built by the control journal. Refusals carry
    /// Node's store messages (`invalid_codevalanche_agent_event_log:<errors>`).
    pub fn append_project_control(&self, event: &Value) -> AgentResult<Value> {
        let writer = self.writer.as_ref().ok_or_else(super::unsigned_mutation)?;
        let id = event["runId"].as_str().unwrap_or_default().to_owned();
        if !kernel::is_project_stream(&id) {
            return Err(AgentError::new(400, "run_id_invalid", "Invalid run ID."));
        }
        let mut event = event.clone();
        if let Some(data) = event["payload"].get("data").cloned() {
            if is_control_kind(event["kind"].as_str().unwrap_or("")) && data.is_object() {
                event["payload"]["data"] = redact_structure(&data);
            }
        }
        let at = event["ts"].as_str().unwrap_or_default().to_owned();
        let mut index = self.lock()?;
        self.require_verified()?;
        let position = index.positions.get(&id).copied();
        let verdict = match position {
            Some(i) => index.runs[i].1.validation.trial(&event),
            None => kernel::ValidationState::new().trial(&event),
        };
        ensure_valid(&verdict, false)?;
        let committed = loop {
            match writer.append(event.clone(), at.clone()) {
                Admission::Admitted(ticket) => break ticket.wait_event(),
                Admission::Backpressure => {
                    writer.wait_ready(Duration::from_millis(20));
                }
                Admission::Refused(reason) => break Err(format!("durable_writer_{reason}")),
            }
        };
        let committed = match committed {
            Ok(event) => event,
            // The writer refused canonicalization before moving any journal files.
            Err(error) if error == PROJECT_CONTROL_DATA_NOT_JSON => {
                return Err(AgentError::new(400, PROJECT_CONTROL_DATA_NOT_JSON, error));
            }
            Err(error) => {
                if ![
                    "run_lease_held",
                    "run_lease_expired_requires_takeover",
                    "run_lease_takeover_grant_mismatch",
                    "project_control_lease_grant_future_clock",
                    "durable_writer_event_too_large",
                ]
                .contains(&error.as_str())
                {
                    index.unavailable = Some(unknown());
                }
                return Err(AgentError::from(error));
            }
        };
        match position {
            Some(i) => {
                let run = &mut index.runs[i].1;
                run.validation.advance(&committed);
                if let Err(error) = ensure_valid(&run.validation.verdict(), false) {
                    index.unavailable = Some(unknown());
                    return Err(error);
                }
                run.events.push(committed.clone());
                run.event_count += 1;
                super::snapshot::fold_summary(&mut run.summary, &committed);
            }
            None => {
                let mut validation = kernel::ValidationState::new();
                validation.advance(&committed);
                if let Err(error) = ensure_valid(&validation.verdict(), false) {
                    index.unavailable = Some(unknown());
                    return Err(error);
                }
                let i = index.runs.len();
                index.positions.insert(id.clone(), i);
                index.runs.push((
                    id,
                    RunIndex {
                        events: vec![committed.clone()],
                        event_count: 1,
                        history_loaded: true,
                        summary: super::snapshot::initial_summary(&committed),
                        projection: kernel::empty_projection(),
                        details: None,
                        validation,
                        policy_opaque: false,
                        control: true,
                        snapshot_part: None,
                    },
                ));
            }
        }
        index.total_events = index.total_events.saturating_add(1);
        super::fold_ids(&mut index.ids, &committed);
        let snapshot = self.maybe_snapshot(&mut index);
        drop(index);
        if let Some(snapshot) = snapshot {
            self.finish_state_snapshot(snapshot);
        }
        Ok(committed)
    }
}
/// The native journal as the Projects control journal's store.
impl codevalanche_projects_lead::journal::ControlStore for RuntimeStore {
    fn list(&self, stream_id: &str) -> Result<Vec<Value>, String> {
        self.list_project_control(stream_id).map_err(|e| e.message)
    }
    fn append(&self, event: &Value) -> Result<Value, String> {
        self.append_project_control(event).map_err(|e| e.message)
    }
    fn validate_log(&self, events: &[Value]) -> Vec<String> {
        kernel::validate_log(events)["errors"]
            .as_array()
            .map(|errors| {
                errors
                    .iter()
                    .filter_map(|e| e.as_str().map(str::to_owned))
                    .collect()
            })
            .unwrap_or_default()
    }
}
impl RuntimeStore {
    /// `prepareProjectControlLeaseTakeover(streamId)`: the grant a control
    /// record carries to take over the stream's expired lease from another
    /// process (the previous app run). Preparing it claims nothing.
    pub fn prepare_project_control_lease_takeover(
        &self,
        stream_id: &str,
        now: &str,
    ) -> AgentResult<Value> {
        {
            let _index = self.lock()?;
            self.require_verified()?;
        }
        let refuse = |code: &str| AgentError::new(409, code, code);
        let first_kind = self
            .list_project_control(stream_id)?
            .first()
            .and_then(|e| e["kind"].as_str().map(str::to_owned));
        if !kernel::is_project_stream(stream_id) || first_kind.as_deref() != Some("project.created")
        {
            return Err(refuse("project_control_takeover_requires_existing_stream"));
        }
        let path = self.config.root_dir.join("leases").join(format!(
            "{}.lease.json",
            canonical::lease_file_stem(stream_id)
        ));
        let previous: Value = match std::fs::read_to_string(&path) {
            Ok(text) => serde_json::from_str(&text).map_err(|_| refuse("run_lease_invalid"))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Err(refuse("project_control_takeover_requires_existing_lease"))
            }
            Err(e) => return Err(AgentError::from(e)),
        };
        let owner = self.config.owner_id.as_str();
        if previous["ownerId"].as_str() == Some(owner) {
            return Err(refuse("project_control_takeover_requires_different_owner"));
        }
        let parse = |s: &str| {
            chrono::DateTime::parse_from_rfc3339(s).map_err(|_| refuse("run_lease_invalid"))
        };
        let expires = previous["expiresAt"].as_str().unwrap_or_default();
        if parse(expires)? > parse(now)? {
            let message = format!(
                "run_lease_held:{}:expires={expires}",
                super::js_string(&previous["ownerId"])
            );
            return Err(AgentError::new(409, "run_lease_held", message));
        }
        let at = parse(now)?.with_timezone(&chrono::Utc);
        let iso = |t: chrono::DateTime<chrono::Utc>| t.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string();
        let or_null = |v: &Value| match v.as_str() {
            Some(s) if !s.is_empty() => v.clone(),
            _ => Value::Null,
        };
        Ok(serde_json::json!({
            "ownerId": owner, "previousOwnerId": or_null(&previous["ownerId"]),
            "acquiredAt": iso(at), "heartbeatAt": iso(at), "expiresAt": iso(at + chrono::Duration::milliseconds(30_000)),
            "previousHeartbeatAt": or_null(&previous["heartbeatAt"]), "previousExpiresAt": or_null(&previous["expiresAt"]),
            "reason": "takeover",
        }))
    }
}
