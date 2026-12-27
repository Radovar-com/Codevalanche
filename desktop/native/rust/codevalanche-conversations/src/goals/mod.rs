//! Goal ledger. Evidence is advisory; completion requires a principal attestation.
mod evidence;
mod keep;
use crate::{attachments::disk, Context, Error, Result};
pub use evidence::{GoalEvidence, Observation, RunEvidenceRequest};
use serde_json::{json, Value};
use std::path::Path;
pub(crate) const GOAL_CAPACITY_REACHED: &str = "goal_capacity_reached";
/// The saved goals cannot be read. The screen says it in the person's language.
pub(crate) const GOAL_LEDGER_INVALID: &str = "goal_ledger_invalid";
const FILE: &str = "conversation-goals.json";
const MAX_SAFE: u64 = 9_007_199_254_740_991;
fn text<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}
fn control_error(code: &str) -> Error {
    Error::new(
        if code == "goal_control_invalid" {
            400
        } else {
            409
        },
        code,
        code,
    )
}
fn completion(message: &str) -> Error {
    Error::new(409, "", message)
}
fn valid_date(v: &Value) -> bool {
    v.as_str()
        .is_some_and(|s| chrono::DateTime::parse_from_rfc3339(s).is_ok())
}
fn strings(values: impl IntoIterator<Item = String>, max: usize) -> Value {
    let mut result = Vec::<String>::new();
    for value in values {
        let v = value.trim();
        if v.is_empty() {
            continue;
        }
        result.retain(|x| x != v);
        result.push(v.into());
    }
    let start = result.len().saturating_sub(max);
    json!(result[start..].to_vec())
}
fn values(v: &Value) -> Vec<String> {
    v.as_array()
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(String::from)
                .collect()
        })
        .unwrap_or_default()
}
fn next_revision(goal: &Value) -> Result<u64> {
    goal["controlRevision"]
        .as_u64()
        .filter(|v| *v < MAX_SAFE)
        .map(|v| v + 1)
        .ok_or_else(|| control_error("goal_control_conflict"))
}
pub(crate) fn invalid_document() -> Error {
    Error::new(500, GOAL_LEDGER_INVALID, "Invalid conversation goals document.")
}
fn validate_goal(goal: &mut Value) -> Result<()> {
    let bad = invalid_document;
    for (k, max) in [("id", 120), ("actorId", 120)] {
        let s = text(goal, k);
        if s.is_empty() || s.chars().count() > max {
            return Err(bad());
        }
    }
    if text(goal, "objective").is_empty()
        || !["active", "complete", "blocked"].contains(&text(goal, "status"))
        || !valid_date(&goal["createdAt"])
        || !valid_date(&goal["updatedAt"])
    {
        return Err(bad());
    }
    if goal
        .get("controlState")
        .is_some_and(|v| !matches!(v.as_str(), Some("running" | "paused" | "stopped")))
    {
        return Err(bad());
    }
    if goal.get("controlRevision").is_none() {
        goal["controlRevision"] = json!(0)
    }
    if goal["controlRevision"]
        .as_u64()
        .is_none_or(|v| v > MAX_SAFE)
    {
        return Err(bad());
    }
    if goal.get("controlReceipts").is_none() {
        goal["controlReceipts"] = json!([])
    }
    if goal["controlReceipts"]
        .as_array()
        .is_none_or(|a| a.len() > 32)
    {
        return Err(bad());
    }
    for (k, max, chars) in [("relatedRunIds", 64, 160), ("evidenceRefs", 256, 500)] {
        if goal.get(k).is_none() {
            goal[k] = json!([])
        }
        let arr = goal[k].as_array().ok_or_else(bad)?;
        if arr.iter().any(|v| {
            v.as_str()
                .is_none_or(|s| s.is_empty() || s.chars().count() > chars)
        }) {
            return Err(bad());
        }
        goal[k] = strings(values(&goal[k]), max);
    }
    if goal["completionRule"]
        != json!({"status":"complete","requiresObjectiveAchieved":true,"requiresNoRequiredWorkRemaining":true,"requiresEvidenceAudit":true})
        || goal["blockedRule"]
            != json!({"status":"blocked","consecutiveBlockedTurnsRequired":3,"requiresSameBlockingCondition":true,"requiresNoMeaningfulProgressAvailable":true})
    {
        return Err(bad());
    }
    if goal
        .get("completionAttestation")
        .is_some_and(|v| !v.is_null())
    {
        let a = &goal["completionAttestation"];
        if goal["status"] != "complete"
            || a["kind"] != "authenticated_principal_attestation"
            || a["reviewedAt"] != goal["completedAt"]
            || a["objectiveSnapshot"] != goal["objective"]
            || a["objectiveAchieved"] != true
            || a["noRequiredWorkRemaining"] != true
            || a["evidenceReviewed"] != true
            || a["evidenceRefs"] != goal["evidenceRefs"]
        {
            return Err(bad());
        }
    }
    Ok(())
}
fn load(root: &Path, wid: &str) -> Result<Vec<Value>> {
    let doc = disk::read_json(root, FILE)?.unwrap_or_else(|| json!({"workspaceId":wid,"goals":[]}));
    if doc["workspaceId"] != wid {
        return Err(Error::new(
            500,
            "goal_ledger_workspace_mismatch",
            "Conversation goals belong to another workspace.",
        ));
    }
    let mut goals = doc["goals"]
        .as_array()
        .ok_or_else(invalid_document)?
        .clone();
    for goal in &mut goals {
        validate_goal(goal)?
    }
    keep::newest(&mut goals);
    Ok(goals)
}
fn save(root: &Path, wid: &str, goals: &mut Vec<Value>) -> Result<()> {
    for goal in goals.iter_mut() {
        validate_goal(goal)?
    }
    let mut unique = Vec::new();
    for goal in goals.drain(..) {
        unique.retain(|g: &Value| g["id"] != goal["id"]);
        unique.push(goal)
    }
    keep::newest(&mut unique);
    *goals = unique;
    disk::write_json(root, FILE, &json!({"workspaceId":wid,"goals":goals}))
}
fn project(goals: &[Value], wid: &str, cid: &str, all: bool) -> Value {
    let filtered = goals
        .iter()
        .filter(|g| {
            g["workspaceId"] == wid
                && g["conversationId"] == cid
                && (all || g["status"] == "active")
        })
        .cloned()
        .collect::<Vec<_>>();
    let active = filtered
        .iter()
        .find(|g| g["status"] == "active")
        .cloned()
        .unwrap_or(Value::Null);
    json!({"goals":filtered,"activeGoal":active})
}
pub fn list(ctx: &Context, wid: &str, cid: &str, all: bool) -> Result<Value> {
    let root = ctx.creator_root(wid, "workspace.read")?;
    let cid = crate::messages::normalize_id(cid);
    Ok(project(&load(&root, wid)?, wid, &cid, all))
}
fn optional(v: &Value, k: &str) -> Value {
    v.get(k)
        .filter(|v| !v.is_null())
        .cloned()
        .unwrap_or(Value::Null)
}
/// Under the ledger lock, an unversioned request is create-only. It must
/// never restart a held goal or replace a target reviewed in another window.
fn verify_set_target(body: &Value, active: Option<&Value>) -> Result<()> {
    match (body.get("goalId"), body.get("expectedControlRevision")) {
        (None, None) => {}
        (Some(id), Some(revision)) if id.is_null() && revision.as_u64() == Some(0) => {}
        (Some(id), Some(revision))
            if id.as_str().is_some_and(|s| !s.is_empty() && s.chars().count() <= 120)
                && revision.as_u64().is_some_and(|v| v <= MAX_SAFE) =>
        {
            return if active.is_some_and(|g| g["id"] == *id && g["controlRevision"] == *revision) {
                Ok(())
            } else {
                Err(control_error("goal_control_conflict"))
            };
        }
        _ => return Err(control_error("goal_control_invalid")),
    }
    if active.is_some() {
        return Err(control_error("goal_control_conflict"));
    }
    Ok(())
}

fn validate_request(body: &Value) -> Result<()> {
    let invalid = || Error::new(400, "", "Invalid goal action request.");
    let bounded = |k: &str, max: usize, required: bool| -> bool {
        body.get(k).is_none() && !required
            || body.get(k).is_some_and(|v| {
                v.as_str().is_some_and(|s| {
                    (!required || !s.is_empty()) && s.chars().count() <= max
                })
            })
    };
    match text(body, "action") {
        "set_goal" if bounded("objective", 4000, true) => (),
        "attach_run" if bounded("goalId", 120, false) && bounded("runId", 160, true) => (),
        "refresh_evidence" if bounded("runId", 160, false) => (),
        "complete_goal"
            if bounded("goalId", 120, true)
                && bounded("summary", 1000, true)
                && valid_date(&body["expectedUpdatedAt"])
                && body["objectiveAchieved"] == true
                && body["noRequiredWorkRemaining"] == true
                && body["evidenceReviewed"] == true =>
        {
            ()
        }
        "pause_goal" | "resume_goal" | "stop_goal"
            if bounded("goalId", 120, true)
                && bounded("intentId", 120, true)
                && bounded("reason", 1000, false)
                && bounded("runId", 160, false)
                && body["expectedControlRevision"]
                    .as_u64()
                    .is_some_and(|v| v <= MAX_SAFE) =>
        {
            ()
        }
        _ => return Err(invalid()),
    }
    Ok(())
}
pub fn action(
    ctx: &Context,
    wid: &str,
    cid: &str,
    body: &Value,
    owner: Option<&dyn GoalEvidence>,
) -> Result<Value> {
    validate_request(body)?;
    let root = ctx.creator_root(wid, "agent.run")?;
    let cid = crate::messages::normalize_id(cid);
    if text(body, "action") == "refresh_evidence" {
        return refresh(ctx, wid, &cid, body, owner);
    }
    disk::with_ledger_lock(&root, FILE, || {
        let mut goals = load(&root, wid)?;
        let now = ctx.now()?;
        let actor = &ctx.projects.owner_id;
        let matches = |g: &Value| g["workspaceId"] == wid && g["conversationId"] == cid;
        let mut written = None;
        match text(body, "action") {
            "set_goal" => {
                let objective = text(body, "objective");
                if objective.trim().is_empty() {
                    return Err(Error::new(500, "", "Goal objective is required."));
                }
                let active = goals.iter().position(|g| matches(g) && g["status"] == "active");
                verify_set_target(body, active.map(|index| &goals[index]))?;
                if active.is_none() && !keep::has_room(&goals) {
                    return Err(control_error(GOAL_CAPACITY_REACHED));
                }
                let mut g=active.map(|i|goals[i].clone()).unwrap_or_else(||json!({"id":format!("goal_{}",ctx.next_id()),"objective":objective,"status":"active","controlState":"running","controlRevision":0,"controlReceipts":[],"createdAt":now,"updatedAt":now,"completedAt":null,"blockedAt":null,"blockedReason":null,"pausedAt":null,"stoppedAt":null,"actorId":actor,"workspaceId":wid,"conversationId":cid,"workspaceRootRef":format!("local:{}",ctx.workspace(wid,"workspace.read").ok().and_then(|m|m["rootDir"].as_str().map(String::from)).unwrap_or_default()),"completionRule":{"status":"complete","requiresObjectiveAchieved":true,"requiresNoRequiredWorkRemaining":true,"requiresEvidenceAudit":true},"blockedRule":{"status":"blocked","consecutiveBlockedTurnsRequired":3,"requiresSameBlockingCondition":true,"requiresNoMeaningfulProgressAvailable":true},"evidenceRefs":[],"relatedRunIds":[],"latestProgressSummary":"Goal created.","consecutiveBlockedTurnCount":0,"blockingCondition":null}));
                g["objective"] = json!(objective);
                g["actorId"] = json!(actor);
                g["updatedAt"] = json!(now);
                g["controlState"] = json!("running");
                g["controlRevision"] = json!(next_revision(&g)?);
                if active.is_some() {
                    g["latestProgressSummary"] = json!("Goal objective updated.");
                    for k in [
                        "completionAttestation",
                        "completedAt",
                        "blockedAt",
                        "blockedReason",
                        "pausedAt",
                        "stoppedAt",
                        "blockingCondition",
                    ] {
                        g[k] = Value::Null
                    }
                    g["evidenceRefs"] = json!([]);
                    g["relatedRunIds"] = json!([]);
                    g.as_object_mut().unwrap().remove("runId");
                    g["consecutiveBlockedTurnCount"] = json!(0);
                }
                written = Some(g.clone());
                if let Some(i) = active {
                    goals[i] = g
                } else {
                    goals.push(g)
                }
            }
            "attach_run" => {
                for g in goals.iter_mut().filter(|g| {
                    g["workspaceId"] == wid
                        && g["conversationId"] == cid
                        && g["status"] == "active"
                        && (body.get("goalId").is_none() || g["id"] == body["goalId"])
                }) {
                    g["runId"] = body["runId"].clone();
                    g["relatedRunIds"] = strings(
                        values(&g["relatedRunIds"])
                            .into_iter()
                            .chain([text(body, "runId").into()]),
                        64,
                    );
                    g["updatedAt"] = json!(now);
                    let held = matches!(text(g, "controlState"), "paused" | "stopped");
                    if !held {
                        g["controlState"] = json!("running");
                        g["pausedAt"] = Value::Null;
                        g["stoppedAt"] = Value::Null;
                        g["latestProgressSummary"] = json!(format!(
                            "Run {} is linked to this goal.",
                            text(body, "runId")
                        ));
                    }
                    g["consecutiveBlockedTurnCount"] = json!(0);
                    g["blockingCondition"] = Value::Null;
                }
            }
            "complete_goal" => {
                let g = goals
                    .iter_mut()
                    .find(|g| {
                        g["workspaceId"] == wid
                            && g["conversationId"] == cid
                            && g["id"] == body["goalId"]
                    })
                    .ok_or_else(|| {
                        completion("Goal completion conflict: the exact active goal was not found.")
                    })?;
                if g["status"] == "complete" {
                    if g["completionAttestation"]["sourceUpdatedAt"] != body["expectedUpdatedAt"] {
                        return Err(completion("Goal completion conflict: the completed goal does not match this retry."));
                    }
                } else {
                    if g["status"] != "active" {
                        return Err(completion(
                            "Goal completion conflict: the exact active goal was not found.",
                        ));
                    }
                    if g["updatedAt"] != body["expectedUpdatedAt"] {
                        return Err(completion(
                            "Goal completion conflict: the goal changed after it was reviewed.",
                        ));
                    }
                    let summary = text(body, "summary").trim();
                    if summary.is_empty() {
                        return Err(Error::new(
                            500,
                            "",
                            "Goal completion attestation summary is required.",
                        ));
                    }
                    g.as_object_mut().unwrap().remove("controlState");
                    g["status"] = json!("complete");
                    g["updatedAt"] = json!(now);
                    g["completedAt"] = json!(now);
                    g["blockedAt"] = Value::Null;
                    g["blockedReason"] = Value::Null;
                    g["latestProgressSummary"] = json!(summary);
                    g["completionAttestation"] = json!({"kind":"authenticated_principal_attestation","actorId":actor,"sourceUpdatedAt":body["expectedUpdatedAt"],"reviewedAt":now,"objectiveSnapshot":g["objective"],"objectiveAchieved":true,"noRequiredWorkRemaining":true,"evidenceReviewed":true,"evidenceRefs":g["evidenceRefs"],"summary":summary});
                    g["consecutiveBlockedTurnCount"] = json!(0);
                    g["blockingCondition"] = Value::Null;
                }
            }
            "pause_goal" | "resume_goal" | "stop_goal" => {
                let state = match text(body, "action") {
                    "pause_goal" => "paused",
                    "resume_goal" => "running",
                    _ => "stopped",
                };
                let reason = text(body, "reason").trim();
                let reason = if reason.is_empty() {
                    Value::Null
                } else {
                    json!(reason)
                };
                let run = optional(body, "runId");
                let g = goals
                    .iter_mut()
                    .find(|g| {
                        g["id"] == body["goalId"]
                            && g["workspaceId"] == wid
                            && g["conversationId"] == cid
                    })
                    .ok_or_else(|| control_error("goal_control_target_not_active"))?;
                let receipt = g["controlReceipts"].as_array().unwrap().iter().find(|r| {
                    r["intentId"] == body["intentId"]
                        && r["expectedControlRevision"] == body["expectedControlRevision"]
                });
                if let Some(r) = receipt {
                    if r["actorId"] != *actor
                        || r["controlState"] != state
                        || r["reason"] != reason
                        || r["runId"] != run
                    {
                        return Err(control_error("goal_control_intent_conflict"));
                    }
                } else {
                    if g["status"] != "active" {
                        return Err(control_error("goal_control_target_not_active"));
                    }
                    if g["controlRevision"] != body["expectedControlRevision"] {
                        return Err(control_error("goal_control_conflict"));
                    }
                    let revision = next_revision(g)?;
                    g["controlState"] = json!(state);
                    g["controlRevision"] = json!(revision);
                    g["updatedAt"] = json!(now);
                    g["pausedAt"] = if state == "paused" {
                        json!(now)
                    } else {
                        Value::Null
                    };
                    g["stoppedAt"] = if state == "stopped" {
                        json!(now)
                    } else {
                        Value::Null
                    };
                    g["latestProgressSummary"] = if !reason.is_null() {
                        reason.clone()
                    } else {
                        json!(match state {
                            "running" => "Goal resumed.",
                            "paused" => "Goal paused. Resume to continue.",
                            _ => "Goal stopped by user. Resume to continue.",
                        })
                    };
                    if !run.is_null() {
                        g["runId"] = run.clone();
                        g["relatedRunIds"] = strings(
                            values(&g["relatedRunIds"])
                                .into_iter()
                                .chain([text(body, "runId").into()]),
                            64,
                        );
                    }
                    let receipts = g["controlReceipts"].as_array_mut().unwrap();
                    receipts.push(json!({"intentId":body["intentId"],"actorId":actor,"expectedControlRevision":body["expectedControlRevision"],"resultControlRevision":revision,"controlState":state,"reason":reason,"runId":run}));
                    if receipts.len() > 32 {
                        receipts.drain(..receipts.len() - 32);
                    }
                }
            }
            _ => return Err(Error::new(400, "", "Unsupported goal action.")),
        }
        save(&root, wid, &mut goals)?;
        let mut result = project(&goals, wid, &cid, true);
        if let Some(g) = written {
            result["goal"] = g
        }
        Ok(result)
    })
}
fn refresh(
    ctx: &Context,
    wid: &str,
    cid: &str,
    body: &Value,
    owner: Option<&dyn GoalEvidence>,
) -> Result<Value> {
    let root = ctx.creator_root(wid, "agent.run")?;
    let run = text(body, "runId");
    if !run.is_empty() && owner.is_none() {
        return Err(Error::new(
            503,
            "fn3_goal_evidence_owner_required",
            "Durable run evidence is temporarily unavailable.",
        ));
    }
    let manifest = ctx.workspace(wid, "workspace.read")?;
    let workspace_root = ctx.projects.root(&manifest)?;
    let initial = load(&root, wid)?;
    let mut observations = Vec::new();
    for g in initial.iter().filter(|g| {
        g["workspaceId"] == wid && g["conversationId"] == cid && g["status"] == "active"
    }) {
        let file = evidence::workspace(ctx, wid, text(g, "objective"))?;
        let run_observation = if run.is_empty() {
            None
        } else {
            owner.unwrap().observe_run(&RunEvidenceRequest {
                workspace_id: wid,
                conversation_id: cid,
                workspace_root: &workspace_root,
                goal_id: text(g, "id"),
                objective: text(g, "objective"),
                run_id: run,
            })?
        };
        let mut refs = file.evidence_refs.clone();
        let mut candidates = Vec::new();
        if file.candidate_observed {
            candidates.push(file.summary.clone())
        }
        if let Some(o) = &run_observation {
            if o.candidate_observed {
                refs.extend(o.evidence_refs.clone());
                candidates.push(o.summary.clone())
            }
        }
        let summary = if candidates.is_empty() {
            file.summary
        } else {
            format!(
                "{} Review the recorded evidence before marking the goal complete.",
                candidates.join(" ")
            )
        };
        observations.push((
            g.clone(),
            refs,
            summary,
            run_observation.is_some_and(|o| o.candidate_observed),
        ));
    }
    disk::with_ledger_lock(&root, FILE, || {
        let mut goals = load(&root, wid)?;
        for (old, refs, summary, run_observed) in observations {
            if let Some(g) = goals.iter_mut().find(|g| {
                g["id"] == old["id"]
                    && g["workspaceId"] == wid
                    && g["conversationId"] == cid
                    && g["status"] == "active"
                    && g["objective"] == old["objective"]
                    && g["controlRevision"] == old["controlRevision"]
            }) {
                g["updatedAt"] = json!(ctx.now()?);
                g["evidenceRefs"] =
                    strings(values(&g["evidenceRefs"]).into_iter().chain(refs), 256);
                if !matches!(text(g, "controlState"), "paused" | "stopped") {
                    g["latestProgressSummary"] = json!(summary)
                }
                if run_observed {
                    g["runId"] = json!(run);
                    g["relatedRunIds"] = strings(
                        values(&g["relatedRunIds"]).into_iter().chain([run.into()]),
                        64,
                    );
                }
            }
        }
        if !initial.is_empty() {
            save(&root, wid, &mut goals)?
        }
        Ok(project(&goals, wid, cid, true))
    })
}
