//! I3 definitions reuse the existing storage, schedule, authority and UI schema.
use crate::*;
use serde_json::{json, Value};

pub const MISSION_ROUTINE_PREFIX: &str = "atm_mission_";
pub fn is_mission_routine_id(id: &str) -> bool {
    id.strip_prefix(MISSION_ROUTINE_PREFIX)
        .is_some_and(|suffix| {
            suffix.len() == 32
                && suffix
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        })
}

impl AutomationDomain {
    /// Called only after Missions recorded the owner's final Yes. The server's
    /// stable key survives a crash after this write but before Missions' ACK.
    pub fn create_mission_routine(
        &self,
        workspace: &Workspace,
        request_id: &str,
        draft: &Value,
        now: i64,
    ) -> Result<Automation> {
        if request_id.is_empty() || request_id.len() > 128 {
            return Err(DomainError::new(400, "mission_routine_request_invalid"));
        }
        let identity = sha256(&serde_json::to_string(&(&workspace.id, request_id))?);
        let id = format!("{MISSION_ROUTINE_PREFIX}{}", &identity[..32]);
        let store = self.store(workspace)?;
        let guard = store.lock()?;
        let mut definitions = guard.definitions()?;
        if let Some(existing) = definitions
            .iter()
            .find(|a| a.id == id && a.workspace_id == workspace.id)
        {
            // Preserve later owner edits, including disabling it. A replay is
            // never permission to overwrite a definition the owner now controls.
            return Ok(existing.clone());
        }
        if definitions
            .iter()
            .filter(|a| a.workspace_id == workspace.id && a.enabled && is_mission_routine_id(&a.id))
            .count()
            >= 10
        {
            return Err(DomainError::new(409, "mission_routine_limit:10"));
        }
        // The current coordinator's own native permission is used at execution;
        // an old saved profile must not add a gate (or downgrade Auto/default).
        let mut validated = draft.clone();
        validated["enabled"] = json!(false);
        let mut definition = create_definition(workspace, &validated, &definitions, now)?;
        if definition.trigger["type"] != "schedule" {
            return Err(DomainError::new(400, "mission_routine_schedule_required"));
        }
        definition.id = id;
        definition.enabled = true;
        definition.misfire_policy = delivery::MisfirePolicyV1::RunOnce;
        let snapshot = capture_definition(&definition)?;
        self.stage(workspace, &guard, &definition, &snapshot, false, now)?;
        definitions.push(definition.clone());
        guard.write_definitions(&definitions)?;
        Ok(definition)
    }

    pub fn list_mission_routines(&self, workspace: &Workspace, now: i64) -> Result<Vec<Value>> {
        let store = self.store(workspace)?;
        let guard = store.lock()?;
        guard.definitions()?.iter()
            .filter(|a|a.workspace_id==workspace.id && is_mission_routine_id(&a.id))
            .map(|a| {
                let mut schedule=a.trigger.clone();
                if let Some(object)=schedule.as_object_mut(){object.remove("type");}
                Ok(json!({"id":a.id,"title":a.name,"prompt":a.instructions,"schedule":schedule,
                    "enabled":a.enabled,"nextRunAt":next_run(a,workspace,now)?.map(iso).transpose()?}))
            }).collect()
    }
}
