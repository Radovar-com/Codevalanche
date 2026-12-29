use crate::*;
use crate::request as input;
use crate::reply::{Flag, Object, Reply, StoredText};
use codevalanche_automation_delivery::{
    next_occurrence, read_clock_deadlines, AutomationDeliveryResultV1, SchedulePresetV1,
};
use serde_json::{json, Value};

const AUTOMATION_OWNERSHIP_PROJECTS: usize = 64;

pub const AUTOMATION_ROUTES: &[(&str, &str)] = &[
    ("/api/codevalanche-desktop/automations", "GET, POST"),
    (
        "/api/codevalanche-desktop/automations/:automationId",
        "PATCH, DELETE",
    ),
    (
        "/api/codevalanche-desktop/automations/:automationId/run",
        "POST",
    ),
    (
        "/api/codevalanche-desktop/automations/:automationId/retry",
        "POST",
    ),
    (
        "/api/codevalanche-desktop/automations/:automationId/cancel",
        "POST",
    ),
    ("/api/codevalanche-desktop/automations/runs", "GET"),
    ("/api/codevalanche-desktop/automations/tick", "GET, POST"),
];
#[derive(Clone, Debug)]
pub struct RouteRequest {
    pub context: AdmittedContext,
    pub method: String,
    pub path: String,
    pub query: Vec<(String, String)>,
    pub body: Value,
    pub now_ms: i64,
}
#[derive(Clone, Debug)]
pub struct RouteResponse {
    pub status: u16,
    pub body: Value,
    pub allow: Option<String>,
}
fn nonempty<'a>(v: Option<&'a str>, error: &str) -> Result<&'a str> {
    v.map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| DomainError::new(400, error))
}
/// The project the caller names, beside its folder (ui-1141: several projects
/// may share a folder; each works by its own id). Optional; when present it is
/// a non-empty string of at most 512 characters.
fn workspace_id_of(value: Option<&Value>, error: &str) -> Result<Option<String>> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(id)) if !id.trim().is_empty() && id.chars().count() <= 512 => {
            Ok(Some(id.trim().to_owned()))
        }
        Some(_) => Err(DomainError::new(400, error)),
    }
}
fn named_workspace(r: &RouteRequest, is_body: bool, error: &str) -> Result<Option<String>> {
    if is_body {
        workspace_id_of(input::PROJECT.value(&r.body), error)
    } else {
        workspace_id_of(input::PROJECT.first(&r.query).map(|id| Value::String(id.into())).as_ref(), error)
    }
}
impl AutomationDomain {
    pub fn handle(&self, r: RouteRequest) -> RouteResponse {
        reply::send(&r.path, self.dispatch(&r))
    }
    fn dispatch(&self, r: &RouteRequest) -> Result<Reply> {
        if r.context.tenant_id.is_empty() || r.context.session_id.is_empty() {
            return Err(DomainError::new(401, "desktop_session_required"));
        }
        let base = "/api/codevalanche-desktop/automations";
        let suffix = r
            .path
            .strip_prefix(base)
            .ok_or_else(|| DomainError::new(404, "route_not_found"))?;
        if !suffix.is_empty() && !suffix.starts_with('/') {
            return Err(DomainError::new(404, "route_not_found"));
        }
        let allow = route_allow(&r.path).ok_or_else(|| DomainError::new(404, "route_not_found"))?;
        if !allow.split(", ").any(|m| m == r.method) {
            return Err(DomainError::new(405, "method_not_allowed"));
        }
        if suffix == "/tick" {
            return if r.method == "POST" {
                self.beat_reply(&r.context, r.now_ms).map(Reply::Tick)
            } else {
                Ok(Reply::Health(reply::Heartbeat {
                    ok: Flag,
                    health: Object(self.scheduler_health()?),
                    background: Object(self.beat.background_health()),
                }))
            };
        }
        if suffix == "/runs" && input::VIEW.first(&r.query) == Some(input::OWNERSHIP) {
            return self.ownership(r).map(|rows| Reply::Runs(reply::Runs::Ownership(rows)));
        }
        let is_body = ["POST", "PATCH"].contains(&r.method.as_str());
        if is_body {
            if suffix.ends_with("/run") || suffix.ends_with("/retry") || suffix.ends_with("/cancel")
            {
                validate_action_body(&r.body)?;
            } else {
                validate_body(&r.body)?;
            }
        }
        let root = if is_body {
            input::ROOT.text(&r.body)
        } else {
            input::ROOT.first(&r.query)
        };
        let error = if suffix.is_empty() && r.method == "POST" {
            "missing_name_instructions_trigger_exact_binding_or_workspace_root"
        } else if suffix.contains("/retry") || suffix.contains("/cancel") {
            "missing_workspace_root_automation_id_or_run_id"
        } else if !suffix.is_empty() && suffix != "/runs" {
            "missing_workspace_root_or_automation_id"
        } else {
            "missing_workspace_root"
        };
        let root = nonempty(root, error)?;
        if root.chars().count() > 4096 {
            return Err(DomainError::new(400, error));
        }
        let named = named_workspace(r, is_body, error)?;
        let w = self.projects.resolve_named(&r.context, root, named.as_deref())?;
        if suffix.is_empty() {
            return match r.method.as_str() {
                "GET" => self.list(&w, r.now_ms).map(Reply::List),
                "POST" => {
                    let store = self.store(&w)?;
                    let g = store.lock()?;
                    let mut rows = g.definitions()?;
                    let mut a = create_definition(&w, &r.body, &rows, r.now_ms)?;
                    a.configure_watch(&r.body)?;
                    if a.enabled && a.trigger["type"] == "schedule" {
                        // Acknowledged new schedules start at creation, even
                        // when the first background beat crosses their due slot.
                        let definition = capture_definition(&a)?;
                        self.stage(&w, &g, &a, &definition, false, r.now_ms)?;
                    }
                    rows.push(a.clone());
                    g.write_definitions(&rows)?;
                    Ok(Reply::Create(reply::Saved { ok: Flag, automation: (&a).into() }))
                }
                _ => unreachable!(),
            };
        }
        if suffix == "/runs" {
            let limit = if let Some(s) = input::LIMIT.first(&r.query) {
                let digits = s.strip_prefix('-').unwrap_or(s);
                if digits.is_empty()
                    || digits.len() > 9
                    || !digits.bytes().all(|b| b.is_ascii_digit())
                {
                    return Err(DomainError::new(400, "missing_workspace_root"));
                }
                s.parse::<i64>().unwrap_or(50).clamp(1, 120) as usize
            } else {
                50
            };
            let filter = input::FILTER.first(&r.query).unwrap_or_default().trim();
            if filter.len() > 512 {
                return Err(DomainError::new(400, "missing_workspace_root"));
            }
            let store = self.store(&w)?;
            let g = store.lock()?;
            let runs = g.runs()?;
            let visible: Vec<_> = runs
                .iter()
                .filter(|v| filter.is_empty() || v["automationId"] == filter)
                .take(limit)
                .cloned()
                .collect();
            let notes = self.occurrences(&g, &runs, filter, limit);
            let error = notes.is_err().then(|| "automation_occurrences_unreadable".to_owned());
            return Ok(Reply::Runs(reply::Runs::History(reply::History {
                ok: Flag,
                runs: visible.into_iter().map(Object).collect(),
                occurrences: notes.unwrap_or_default().into_iter().map(Object).collect(),
                error,
            })));
        }
        let parts: Vec<_> = suffix.trim_start_matches('/').split('/').collect();
        let id = nonempty(parts.first().copied(), error)?;
        if id.len() > 512
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        {
            return Err(DomainError::new(400, error));
        }
        if parts.len() == 1 {
            return match r.method.as_str() {
                "PATCH" => {
                    let store = self.store(&w)?;
                    let g = store.lock()?;
                    let mut rows = g.definitions()?;
                    let a = rows
                        .iter()
                        .find(|a| a.id == id)
                        .ok_or_else(|| DomainError::new(404, "automation_not_found"))?;
                    if (!r.body["watchFile"].is_null() || a.watch.is_some())
                        && (a.workspace_id != w.id || a.workspace_root != w.root)
                    {
                        return Err(DomainError::new(409, "automation_watch_stale"));
                    }
                    let edited = patch_definition(a, &r.body, r.now_ms)?;
                    if !a.enabled && edited.enabled && is_mission_routine_id(id)
                        && rows.iter().filter(|other| other.workspace_id == w.id
                            && other.enabled && is_mission_routine_id(&other.id)).count() >= 10
                    {
                        return Err(DomainError::new(409, "mission_routine_limit:10"));
                    }
                    self.stage_resume(&w, &g, a, &edited, r.now_ms)?;
                    *rows.iter_mut().find(|a| a.id == id)
                        .ok_or_else(|| DomainError::new(404, "automation_not_found"))? = edited.clone();
                    g.write_definitions(&rows)?;
                    Ok(Reply::Edit(reply::Saved { ok: Flag, automation: (&edited).into() }))
                }
                "DELETE" => {
                    let store = self.store(&w)?;
                    let g = store.lock()?;
                    let mut rows = g.definitions()?;
                    if !rows.iter().any(|a| a.id == id) {
                        return Err(DomainError::new(404, "automation_not_found"));
                    }
                    let state = self.delivery.read()?;
                    let mut runs = g.runs()?;
                    if state.leases().any(|l| {
                        l.authority_id.as_str()
                            == format!("adv1:{}:{id}", workspace_digest(&w.root))
                    }) || runs
                        .iter()
                        .any(|r| r["automationId"] == id && r["outcome"] == "running")
                    {
                        return Err(DomainError::new(409, "previous_run_running"));
                    }
                    let mut notes: Vec<Value> = g.read("occurrence-notes.json")?;
                    runs.retain(|run| run["automationId"] != id);
                    notes.retain(|note| note["automationId"] != id);
                    // Keep the definition until its presentation ledgers have
                    // been cleaned, so an interrupted delete remains retryable.
                    // Native custody and independent effect evidence are not
                    // presentation history and are never erased by this filter.
                    g.write("runs.json", &runs)?;
                    g.write("occurrence-notes.json", &notes)?;
                    rows.retain(|a| a.id != id);
                    g.write_definitions(&rows)?;
                    for record in state.authorities.values() {
                        if record.projection.automation_id == id
                            && record.projection.workspace_root_digest == workspace_digest(&w.root)
                        {
                            self.mutate(|a| {
                                a.retire_authority(
                                    &record.projection.authority_id,
                                    &record.projection.fingerprint,
                                    r.now_ms,
                                )
                            })?;
                        }
                    }
                    Ok(Reply::Delete(reply::Deleted { ok: Flag }))
                }
                _ => unreachable!(),
            };
        }
        match parts.get(1).copied() {
            Some("run") => {
                if let Some(decision) = input::DECISION.get(&r.body) {
                    return self.decide_change(&r.context, &w, id, decision, r.now_ms).map(Reply::Run);
                }
                let result = self.manual(&r.context, &w, id, None, false, r.now_ms)?;
                Ok(Reply::Run(result.without_attempt()))
            }
            Some("retry") => {
                let run = nonempty(input::RUN.text(&r.body), error)?;
                self.manual(
                    &r.context,
                    &w,
                    id,
                    Some(run),
                    input::LATEST.enabled(&r.body),
                    r.now_ms,
                ).map(Reply::Retry)
            }
            Some("cancel") => {
                let run = nonempty(input::RUN.text(&r.body), error)?;
                self.cancel(&r.context, &w, id, run, r.now_ms).map(Reply::Cancel)
            }
            _ => Err(DomainError::new(404, "route_not_found")),
        }
    }
    fn ownership(&self, r: &RouteRequest) -> Result<reply::Ownership> {
        // The n-th `workspaceId`, when the caller sends one per root, names the
        // project of the n-th `workspaceRoot` (ui-1141): a folder several
        // projects share is then read once per project, each from its own ledger.
        let raw_roots: Vec<&str> = input::ROOT.all(&r.query);
        let raw_ids: Vec<&str> = input::PROJECT.all(&r.query);
        if !raw_ids.is_empty()
            && (raw_ids.len() != raw_roots.len() || raw_ids.iter().any(|id| id.is_empty() || id.chars().count() > 512))
        {
            return Err(DomainError::new(400, "missing_workspace_root"));
        }
        let mut roots: Vec<(&str, Option<&str>)> = vec![];
        for (index, v) in raw_roots.iter().enumerate() {
            let pair = (*v, raw_ids.get(index).copied());
            if !v.is_empty() && !roots.contains(&pair) {
                roots.push(pair);
            }
        }
        if roots.is_empty() {
            return Err(DomainError::new(400, "missing_workspace_root"));
        }
        if roots.len() > AUTOMATION_OWNERSHIP_PROJECTS {
            return Err(DomainError::new(400, "too_many_workspace_roots"));
        }
        let mut workspaces = vec![];
        for (root, named) in roots {
            let item: Result<reply::Owner> = (|| {
                let w = self.projects.resolve_named(&r.context, root, named)?;
                let store = self.store(&w)?;
                let g = store.lock()?;
                let runs: Vec<_> = g
                    .runs()?
                    .into_iter()
                    .take(50)
                    .map(|r| reply::Entry {
                        automation: StoredText(r["automationId"].clone()),
                        conversation: r.get("conversationId").cloned().map(StoredText),
                        kind: r["definition"].get("kind").cloned().map(StoredText),
                    })
                    .collect();
                Ok(reply::Owner {
                    root: root.into(), ok: Flag, runs, id: named.map(str::to_owned),
                })
            })();
            workspaces.push(match item {
                Ok(row) => reply::WorkspaceRow::Read(row),
                Err(e) => reply::WorkspaceRow::Failed(reply::Unreadable {
                    root: root.into(), ok: Flag,
                    error: if e.status == 403 { e.code } else { "automation_runs_unreadable".into() },
                    id: named.map(str::to_owned),
                }),
            });
        }
        Ok(reply::Ownership { ok: Flag, workspaces })
    }
    fn occurrences(
        &self,
        g: &WorkspaceGuard,
        runs: &[Value],
        filter: &str,
        limit: usize,
    ) -> Result<Vec<Value>> {
        let notes: Vec<Value> = g.read("occurrence-notes.json")?;
        let mut out: Vec<Value> = notes
            .into_iter()
            .filter(|n| filter.is_empty() || n["automationId"] == filter)
            .filter(|n| {
                n["skipReason"] != "previous_run_running"
                    || !runs.iter().any(|r| {
                        r["automationId"] == n["automationId"]
                            && r["scheduledFor"].as_str().and_then(|s| millis(s).ok())
                                == n["scheduledForMs"].as_i64()
                    })
            })
            .map(|mut n| {
                n["disposition"] = json!(if n["skipReason"] == "previous_run_running" {
                    "deferred"
                } else {
                    "skipped"
                });
                n
            })
            .collect();
        out.sort_by(|a, b| b["occurredAtMs"].as_i64().cmp(&a["occurredAtMs"].as_i64()));
        out.truncate(limit);
        Ok(out)
    }
    fn list(&self, w: &Workspace, now: i64) -> Result<reply::Page> {
        let store = self.store(w)?;
        let g = store.lock()?;
        let definitions = g.definitions()?;
        let runs = g.runs()?;
        let state = self.delivery.read()?;
        let evidence = g.read::<Value>("native-success-evidence.json");
        let evidence_error = evidence.as_ref().err();
        let health = self.scheduler_health()?;
        let mut items = vec![];
        for mut a in definitions {
            if a.kind != "thread_retention"
                && !is_mission_routine_id(&a.id)
                && !permission_valid(a.harness_id.as_deref(), a.native_permission.as_ref())
            {
                a.enabled = false
            }
            let own: Vec<_> = runs.iter().filter(|r| r["automationId"] == a.id).collect();
            let active = state.leases().find(|l| {
                l.authority_id.as_str() == format!("adv1:{}:{}", workspace_digest(&w.root), a.id)
            });
            let running_row = active.and_then(|l| own.iter().find(|r| r["runId"] == l.run_id));
            let latest = own.first();
            let cooldown = cooldown_until(&a, &runs)?.filter(|n| *n > now);
            // The queue follows the root through all attempts. The original
            // history row may have been evicted or had its first deadline
            // cleared when attempt two started.
            let key = format!("adv1:{}:{}", workspace_digest(&w.root), a.id);
            let pending = if let Some(record) = state.authorities.get(&key) {
                let source = record.retry_sources.iter()
                    .filter(|s| s.expires_at_ms >= now)
                    .min_by_key(|s| (s.due_at_ms, s.next_attempt));
                if let Some(source) = source {
                    let due = source.due_at_ms.max(cooldown.unwrap_or(0));
                    Some(reply::Pending {
                        run_id: StoredText(json!(source.source_run_id)),
                        attempt: u64::from(source.next_attempt),
                        at: StoredText(json!(iso(due)?)),
                    })
                } else {
                    None
                }
            } else {
                own.iter().find(|r| {
                    r.get("retryScheduledFor").is_some() && r["retryAttemptsExhausted"] != true
                }).map(|r| reply::Pending {
                    run_id: StoredText(r["runId"].clone()),
                    attempt: r["attempt"].as_u64().unwrap_or(1) + 1,
                    at: StoredText(r["retryScheduledFor"].clone()),
                })
            };
            let err = health["automationErrors"]
                .as_array()
                .and_then(|e| {
                    e.iter()
                        .find(|e| e["automationId"] == a.id && e["workspaceRoot"] == w.root)
                })
                .cloned();
            let evidence_errors = evidence_error.into_iter().map(|e| reply::Evidence {
                workspace_root: w.root.clone(), automation_id: a.id.clone(),
                operation: "read".into(),
                code: if e.code == "automation_ledger_invalid" {
                    "success_evidence_corrupt"
                } else { "success_evidence_io" }.into(),
                run_id: None, at: iso(now).unwrap_or_default(),
            }).collect();
            let mut item = reply::Item {
                automation: (&a).into(), schedule_label: schedule_label(&a.trigger)?,
                next_run_at: next_run(&a, w, now)?.map(iso).transpose()?,
                running: active.is_some(), running_run_id: active.map(|l| l.run_id.clone()),
                cancel_requested: running_row.is_some_and(|r| r.get("cancelRequestedAt").is_some()),
                last_run: own.iter().copied().find(|r| r["outcome"] != "running").cloned().map(Object),
                current_attempt: latest.and_then(|r| r["attempt"].as_u64()).unwrap_or(1),
                exhausted: pending.is_none() && latest.is_some_and(|r| r["retryAttemptsExhausted"] == true),
                pending_retry: pending, cooldown_until: cooldown.map(iso).transpose()?,
                scheduler_error: err.map(Object), evidence_errors, recovery: None, admission: None,
            };
            let queued = running_row.is_some_and(|r| r["admissionState"] == "pending");
            if active.is_some_and(|lease| match &evidence {
                Err(_) => true,
                Ok(rows) => match runtime::receipt(rows, lease, now) {
                    Err(_) => true,
                    Ok(None) => !queued && now > lease.lease_expires_at_ms,
                    Ok(Some(_)) => false,
                },
            }) {
                item.recovery = Some(Flag);
            } else if queued {
                item.admission = Some(Flag);
            }
            items.push(item);
        }
        Ok(reply::Page {
            ok: Flag, root: w.root.clone(), zone: w.time_zone.clone(), items, health: Object(health),
        })
    }
    /// Full read-only deadline inventory. All retry roots are retained; schedule
    /// deadlines keep their original slot while only retries wait for cooldown.
    pub fn clock_inventory(&self, c: &AdmittedContext, now: i64) -> Result<Value> {
        let state = self.delivery.read()?;
        let mut deadlines = vec![];
        let mut blocked = state.leases().next().is_some() || !state.projections.is_empty();
        let health = self
            .health
            .lock()
            .map_err(|_| DomainError::new(500, "automation_state_poisoned"))?;
        blocked |= !health["lastTickError"].is_null()
            || health["automationErrors"]
                .as_array()
                .is_some_and(|errors| !errors.is_empty());
        drop(health);
        for w in self.projects.enumerate(c)? {
            let store = self.store(&w)?;
            let g = store.lock()?;
            let runs = g.runs()?;
            for a in g.definitions()? {
                if !a.enabled {
                    continue;
                }
                let id = codevalanche_automation_delivery::AuthorityIdV1::parse(&format!(
                    "adv1:{}:{}",
                    workspace_digest(&w.root),
                    a.id
                ))?;
                let expected = projection(
                    &a,
                    &w,
                    &capture_definition(&a)?,
                    cooldown_until(&a, &runs)?,
                    false,
                )?;
                blocked |= state.authorities.get(id.as_str()).is_none_or(|record| {
                    !record.active || record.projection.fingerprint != expected.fingerprint
                });
                if let Some(ms) = next_run(&a, &w, now)? {
                    deadlines.push(json!({"kind":"schedule","authorityId":id,"dueAtMs":ms}));
                }
                if let AutomationDeliveryResultV1::ClockDeadlines {
                    retry_deadlines,
                    deferred_at_ms,
                    cooldown_until_ms,
                    ..
                } = read_clock_deadlines(&state, &id)
                {
                    blocked |= deferred_at_ms.is_some();
                    for retry in retry_deadlines {
                        deadlines.push(json!({"kind":"retry","authorityId":id,"rootOccurrenceId":retry.root_occurrence_id,"dueAtMs":retry.due_at_ms.max(cooldown_until_ms.unwrap_or(0))}));
                    }
                }
            }
        }
        deadlines.sort_by_key(|d| d["dueAtMs"].as_i64().unwrap_or(i64::MAX));
        Ok(json!({"deadlines":deadlines,"blocked":blocked}))
    }
}
pub(crate) fn route_allow(path: &str) -> Option<&'static str> {
    let suffix = path.strip_prefix("/api/codevalanche-desktop/automations")?;
    match suffix {
        "" => Some("GET, POST"),
        "/runs" => Some("GET"),
        "/tick" => Some("GET, POST"),
        _ => {
            let p: Vec<_> = suffix.strip_prefix('/')?.split('/').collect();
            match p.as_slice() {
                [id] if !id.is_empty() => Some("PATCH, DELETE"),
                [id, "run" | "retry" | "cancel"] if !id.is_empty() => Some("POST"),
                _ => None,
            }
        }
    }
}
pub fn next_run(a: &Automation, w: &Workspace, now: i64) -> Result<Option<i64>> {
    if !a.enabled {
        return Ok(None);
    }
    let Some(spec) = schedule_spec(&a.trigger)? else {
        return Ok(None);
    };
    let slot = next_occurrence(&spec, &w.time_zone, now)?
        .ok_or_else(|| DomainError::new(500, "schedule_next_run_unavailable"))?;
    Ok(Some(slot))
}
fn schedule_label(t: &Value) -> Result<String> {
    let Some(s) = schedule_spec(t)? else {
        return Ok("Manual".into());
    };
    let time = format!("{:02}:{:02}", s.hour, s.minute);
    Ok(match s.preset {
        SchedulePresetV1::Hourly => "Hourly".into(),
        SchedulePresetV1::Daily => format!("Daily at {time}"),
        SchedulePresetV1::Weekdays => format!("Weekdays at {time}"),
        SchedulePresetV1::Weekly => format!(
            "Weekly · {} {time}",
            [
                "Mondays",
                "Tuesdays",
                "Wednesdays",
                "Thursdays",
                "Fridays",
                "Saturdays",
                "Sundays"
            ][usize::from(s.weekday.unwrap_or(1) - 1)]
        ),
    })
}
