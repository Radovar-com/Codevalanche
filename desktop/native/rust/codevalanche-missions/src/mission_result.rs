//! B5 and completion 3 (mandate "ordinea mesajelor", 5 Dec 2026): the
//! mission's result next to the Coordinator's conclusion, for every mission
//! (no legacy `goal` needed), with what each worker reported, what the app
//! verified, what stopped and what still waits, kept per attempt; and every
//! verified result pinned to the worker, attempt, message (run) and the
//! version (content hash) of each resource that justified it.

use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::engine::Missions;
use crate::error::MissionsResult;
use crate::model::{Agent, AgentState};
use crate::turns::{CheckRecord, TurnEnd, TurnRecord};

/// The content identity of a proof (execuție 36, COR-K): sha256 over the
/// check id and each verified file's path and recorded hash, in path order.
/// Two PDFs with the same name and different contents give two fingerprints,
/// so the screen keeps the exact verification it opened while a later attempt
/// of the same worker turns green.
pub fn proof_fingerprint(check: &CheckRecord) -> String {
    let mut entries: Vec<String> = check.evidence.as_ref().and_then(|e| e["files"].as_array()).into_iter().flatten()
        .map(|f| format!("{}\u{0}{}", f["path"].as_str().unwrap_or_default(), f["sha256"].as_str().unwrap_or_default()))
        .collect();
    entries.sort();
    let mut hasher = Sha256::new();
    hasher.update(format!("check:{}\n", check.id));
    hasher.update(entries.join("\n"));
    hasher.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// A verified check's proof, with how each resource stands now: `same`,
/// `changed` (another version: the proof is the earlier one's), `missing`
/// or `unknown` (the app does not know the folder on this PC).
pub fn proof(agent_id: &str, check: &CheckRecord) -> Value {
    render_proof(agent_id, check, &mut Snapshot::new(), None)
}

// Within one result every attempt compares against the same snapshot.
// Never cache across requests, even for equal mtimes and file sizes.
type Snapshot = std::collections::HashMap<(String, String), crate::verify::Resource>;

fn render_proof(agent_id: &str, check: &CheckRecord, snapshot: &mut Snapshot, delivered: Option<&str>) -> Value {
    use crate::verify::Resource;
    let evidence = check.evidence.as_ref().unwrap_or(&Value::Null);
    let folder = delivered.or_else(|| evidence["folder"].as_str());
    let resources: Vec<Value> = evidence["files"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|file| {
            let path = file["path"].as_str().unwrap_or_default();
            let recorded = file["sha256"].as_str();
            let now = match folder {
                None => "unknown",
                Some(folder) => match snapshot.entry((folder.into(), path.into()))
                    .or_insert_with(|| crate::verify::resource(folder, path)) {
                    Resource::Missing => "missing",
                    Resource::Unknown => "unknown",
                    Resource::File(current) if Some(current.as_str()) == recorded => "same",
                    Resource::File(_) => "changed",
                },
            };
            json!({"path": path, "sha256": recorded, "now": now, "change": file["change"]})
        })
        .collect();
    let mut proof = json!({
        "agentId": agent_id,
        "attempt": check.turn_no,
        "runId": check.run_id,
        "checkId": check.id,
        "fingerprint": proof_fingerprint(check),
        "kind": check.kind,
        "candidateCommit": evidence["candidateCommit"],
        "candidateTree": evidence["candidateTree"],
        "targetSha": evidence["targetSha"],
        "resources": resources,
    });
    if let Some(changes) = evidence.get("testChanges") {
        proof["testChanges"] = changes.clone();
    }
    proof
}

/// The row is indexed by worker and turn, but its payload can outlive a
/// retry, an import or a newer task. Never attribute it by turn number alone.
fn bound_check(check: &CheckRecord, turn: &TurnRecord) -> bool {
    if turn.end != Some(TurnEnd::Finished)
        || check.agent_id != turn.agent_id
        || check.turn_no != Some(turn.turn_no)
        || check.run_id.as_deref() != Some(turn.run_id.as_str())
        || check.requirement_rev != Some(turn.requirement_rev)
        || turn.run_id.is_empty()
        || turn.ended_at_ms.is_some_and(|end| check.source_at_ms < end)
    {
        return false;
    }
    let Some(e) = &check.evidence else { return false };
    // Receipts written before workspace/agent tags still have a run id.
    let (Some(start), Some(end)) = (e["startedAtMs"].as_i64(), e["endedAtMs"].as_i64()) else { return false };
    start <= end
        && turn.ended_at_ms.is_some_and(|finished| start >= finished)
        && e["runner"] == "app"
        && e.get("agentId").is_none_or(|id| id == &turn.agent_id)
        && e.get("workspaceId").is_none_or(|id| id == &turn.workspace_id)
        && e["turnNo"] == turn.turn_no
        && e["runId"] == turn.run_id
        && e["requirementRev"] == turn.requirement_rev
        && check.kind.as_deref().is_some_and(|k| crate::verify::KINDS.contains(&k) && e["kind"] == k)
}

pub(crate) fn bound_pass(check: &CheckRecord, turn: &TurnRecord) -> bool {
    if check.outcome != "passed" || !bound_check(check, turn) {
        return false;
    }
    let Some(ev) = check.evidence.as_ref() else { return false };
    if let Some(work) = turn.facts.get("observedWork") {
        let Some((folder, files)) = ev["folder"].as_str().zip(ev["files"].as_array()) else { return false };
        if !crate::verify::same_observation(work, &turn.run_id, folder, files) {
            return false;
        }
    }
    if incomplete(turn.report.as_ref(), ev).is_some() || (failed_agent_test(turn) && ev["tests"]["status"] != "passed") {
        return false;
    }
    let present = |name: &str| ev[name].as_str().is_some_and(|s| !s.trim().is_empty());
    let executed = || ev["exitCode"] == 0 && ev["timedOut"] != true && ev["error"].is_null()
        && !matches!(ev["tests"]["status"].as_str(), Some("failed" | "empty"))
        && present("checkId") && present("command");
    match check.kind.as_deref() {
        Some("command") => executed(),
        Some("recompute") => executed() && present("observedOutput") && present("reportedResult"),
        Some("cross") => ev["candidateRunId"] == turn.run_id && present("verifierRunId")
            && ev["verifierRunId"] != turn.run_id && present("verifier") && ev["verifier"] != turn.agent_id
            && present("candidateResult") && present("verifierResult"),
        Some("review") => ev["candidateRunId"] == turn.run_id && present("verifierRunId")
            && ev["verifierRunId"] != turn.run_id && present("verifier") && ev["verifier"] != turn.agent_id
            && ev["problems"].as_array().is_some_and(Vec::is_empty),
        Some("read") => present("covers") && check.note.as_deref().is_some_and(|s| !s.trim().is_empty()),
        _ => false,
    }
}

/// The receipt needs its original scope on replay. The card and tool reply only show checked files.
pub(crate) fn public_evidence(mut evidence: Value) -> Value {
    if let Some(fields) = evidence.as_object_mut() {
        fields.remove("claimContext");
    }
    evidence
}

/// Why a successful observation does not establish completion. A read
/// of a written analysis can stand on its own. A claimed edit cannot.
pub(crate) fn incomplete(report: Option<&Value>, evidence: &Value) -> Option<&'static str> {
    let report = report.unwrap_or(&Value::Null);
    if matches!(report["status"].as_str(), Some("partial" | "blocked")) {
        return Some("work_incomplete");
    }
    let Some(files) = evidence["files"].as_array() else { return Some("files_unknown") };
    if files.is_empty() && evidence["candidateCommit"].is_string() {
        return Some("changes_unconfirmed");
    }
    if files.iter().any(|f| f["sha256"].is_null() && f["change"] != "deleted") {
        return Some("files_unknown");
    }
    let claims = report["changed_files"].as_array().filter(|a| !a.is_empty())?;
    // Both report::validate and verify::fingerprints already use report::normalize_path.
    // Keep path identity exact, including case. Never look up a claimed path on disk.
    let mut paths: std::collections::HashMap<_, _> = files.iter().filter_map(|f| {
        let hash = f.get("sha256")?;
        let deletion = hash.is_null() && f["change"] == "deleted" && evidence["candidateCommit"].is_string();
        let written = hash.as_str().is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()));
        f["path"].as_str().filter(|_| written || deletion).map(|path| (path, true))
    }).collect();
    if paths.is_empty() {
        return Some("changes_unconfirmed");
    }
    // Only the engine can set aside a changed path. It is not a verified resource.
    let context = &evidence["claimContext"];
    if evidence["ownCheckout"] == true {
        for key in ["held", "excluded"] {
            for held in context[key].as_array().into_iter().flatten().filter_map(Value::as_str) {
                paths.entry(held).or_insert(false);
            }
        }
    }
    let zone = context["zone"].as_array().into_iter().flatten().filter_map(Value::as_str);
    let mut verified_claim = false;
    for claim in claims {
        let Some(path) = claim.as_str() else { return Some("changes_unconfirmed") };
        if path.contains(':') || path.split('/').any(|p| matches!(p, "" | "." | "..")) {
            return Some("changes_unconfirmed");
        }
        let matched = paths.get(path).or_else(|| {
            let mut candidates = zone.clone().filter_map(|z| paths.get(format!("{z}/{path}").as_str()));
            let first = candidates.next()?;
            candidates.next().is_none().then_some(first)
        });
        let Some(verified) = matched else { return Some("changes_unconfirmed") };
        verified_claim |= *verified;
    }
    // Exclusions explain omissions but cannot be the entire declared result.
    (!verified_claim).then_some("changes_unconfirmed")
}

/// Some harnesses provide structured command exits for the run. The report
/// only identifies the test commands. It never supplies their exit codes or
/// instructs the app to execute anything. A retry supersedes an earlier exit.
pub(crate) fn failed_agent_test(turn: &TurnRecord) -> bool {
    let Some(commands) = turn.facts["agent_commands"].as_array() else { return false };
    let Some(tests) = turn.report.as_ref().and_then(|r| r["tests"].as_array()) else { return false };
    let mut exits = std::collections::HashMap::new();
    for entry in commands.iter().filter(|c| c["by"] == "agent") {
        if let Some(command) = entry["command"].as_str() {
            exits.insert(command.trim(), entry["exitCode"].as_i64());
        }
    }
    tests.iter().filter_map(|test| test.as_str().or_else(|| test["cmd"].as_str()))
        .map(str::trim).filter(|s| !s.is_empty())
        .any(|command| exits.get(command).copied().flatten().is_some_and(|code| code != 0))
}

fn tests_for(turn: &TurnRecord, check: Option<&CheckRecord>, current: bool) -> Value {
    if let Some((row, ev)) = check
        .filter(|row| bound_check(row, turn))
        .and_then(|row| row.evidence.as_ref().map(|ev| (row, ev)))
    {
        if matches!(row.kind.as_deref(), Some("command" | "recompute")) {
            let mut tests = ev["tests"].clone();
            if !tests.is_object() {
                tests = json!({"status":"unknown", "source":"app"});
            }
            if row.stale_at_ms.is_some() || (row.outcome == "passed" && !current) {
                tests["status"] = json!("stale");
            } else if ev["timedOut"] == true || ev["exitCode"].as_i64().is_none() {
                tests["status"] = json!("unable");
            } else if ev["exitCode"] != 0 || row.outcome == "failed" {
                tests["status"] = json!("failed");
            } else if row.outcome != "passed" && tests["status"] != "empty" {
                tests["status"] = json!("unable");
            }
            tests["exitCode"] = ev["exitCode"].clone();
            return tests;
        }
    }
    if failed_agent_test(turn) {
        return json!({"status":"failed", "source":"harness"});
    }
    if turn.report.as_ref().and_then(|r| r["tests"].as_array()).is_some_and(|a| !a.is_empty()) {
        return json!({"status":"reported", "source":"agent"});
    }
    json!({"status":"unknown"})
}

fn stopped(agent: &Agent) -> bool {
    agent.stopping()
        || agent.state == AgentState::Cancelled
        || (agent.state == AgentState::Idle && agent.waiting_reason.as_deref() == Some(crate::model::STOPPED_IN_TURN))
}

/// Where the worker's current attempt stands.
fn current_status(agent: &Agent, verified: bool) -> &'static str {
    if stopped(agent) {
        "stopped"
    } else if agent.state == AgentState::Failed {
        "failed"
    } else if agent.waits_for_owner() {
        "waiting"
    } else if agent.shown_state().is_running() || agent.shown_state() == AgentState::Queued {
        "working"
    } else if verified {
        "verified"
    } else {
        "reported"
    }
}

/// An earlier attempt, as it ended.
fn earlier_status(turn: &TurnRecord, verified: bool, check_failed: bool) -> &'static str {
    if verified {
        return "verified";
    }
    match turn.end {
        // F05: its check found it wrong: that attempt failed, whatever its run said.
        _ if check_failed => "failed",
        Some(TurnEnd::Stopped) => "stopped",
        Some(TurnEnd::Failed) => "failed",
        _ => "reported",
    }
}

impl Missions {
    /// `view.missionResult` (contract INTERFATA-B-C.md §3–4).
    pub fn mission_result_json(&self, workspace_id: &str) -> MissionsResult<Value> {
        let project = self.project_of(workspace_id)?;
        let agents = self.agents_shown(self.store.agents(workspace_id)?);
        let conclusion = self
            .ports
            .read_conversation(&project, &project.coordinator_conversation_id, 20)
            .ok()
            .and_then(|rows| rows.into_iter().rev().find(|r| r.role == "assistant" && !r.text.trim().is_empty()))
            .map(|row| json!({"text": crate::text::bound(&row.text, 8000), "at": row.at}));
        let mut counts = json!({"verified": 0, "reported": 0, "stopped": 0, "waiting": 0, "working": 0, "failed": 0});
        let mut workers = Vec::new();
        // Plan in chat 5.4: when the mission's work began and last ended, read from the turn ledger the engine
        // already keeps (no new state). A turn recorded before the ledger had times gives none: the screen then
        // shows no duration rather than a guess.
        let (mut started_at_ms, mut ended_at_ms): (Option<i64>, Option<i64>) = (None, None);
        let mut worked = Vec::new();
        let mut snapshot = Snapshot::new();
        let project_folder = self.ports.project_folder(&project);
        for agent in &agents {
            let turns = self.store.agent_turns(workspace_id, &agent.agent_id)?;
            for turn in &turns {
                worked.extend(turn.started_at_ms.zip(turn.ended_at_ms));
                started_at_ms = match (started_at_ms, turn.started_at_ms) { (Some(a), Some(b)) => Some(a.min(b)), (a, b) => a.or(b) };
                ended_at_ms = match (ended_at_ms, turn.ended_at_ms) { (Some(a), Some(b)) => Some(a.max(b)), (a, b) => a.or(b) };
            }
            let checks = self.store.agent_checks(workspace_id, &agent.agent_id)?;
            let attempt = turns.last().map_or(0, |t| t.turn_no);
            // The newest verdict supersedes even a successful earlier one.
            // Index once for all attempts. Historical proofs keep their version.
            let by_turn: std::collections::HashMap<_, _> = checks.iter()
                .filter_map(|c| c.turn_no.map(|n| (n, c))).collect();
            let pass_of = |turn: &TurnRecord| {
                by_turn.get(&turn.turn_no).copied().filter(|c| bound_pass(c, turn))
            };
            // The check that found an attempt wrong, while no later one took its place.
            let failed_check = |turn: &TurnRecord| by_turn.get(&turn.turn_no).filter(|c| c.outcome == "failed" && c.run_id.as_deref() == Some(turn.run_id.as_str())).map(|c| c.id);
            let current_pass = turns.last().and_then(pass_of)
                .filter(|c| c.stale_at_ms.is_none() && c.requirement_rev == Some(agent.requirement_rev));
            let version = current_pass.and_then(|c| {
                let ev = c.evidence.as_ref()?;
                let merge = project.settings.agent_merges.get(&agent.agent_id);
                // The ledger and the stored candidate must agree, even if
                // the worker files still happen to have identical contents.
                // A read may follow a rebuilt candidate by its actual files.
                if let Some(candidate) = merge.and_then(|m| m.get("candidate")).filter(|c| c.is_object()) {
                    if ev["candidateCommit"].is_string() || matches!(c.kind.as_deref(), Some("command" | "recompute")) {
                        let rebuilt = ev["candidateCommit"] != candidate["commit"];
                        if rebuilt {
                            // A command counts for the same content on the same base (N08),
                            // when the commit it ran on is really that content.
                            let read = matches!(c.kind.as_deref(), Some("read" | "cross" | "review"));
                            if !crate::verify::evidence_covers(ev, candidate) || !read && !crate::merge::holds_tree(ev, candidate) {
                                return None;
                            }
                        } else if !crate::verify::evidence_matches(ev, candidate) {
                            return None;
                        }
                    }
                }
                let mut delivered = None;
                if ev["files"].as_array().is_some_and(|files| !files.is_empty()) {
                    if ev["ownCheckout"] == true {
                        if agent.worktree_path.is_none() {
                            // A released checkout can only follow the app's recorded delivery.
                            let state = merge.filter(|s| s["state"] == "delivered"
                                && s["commit"].is_string() && (s["commit"] == ev["candidateCommit"]
                                    || s["commit"] == s["candidate"]["commit"] && crate::verify::evidence_matches(ev, &s["candidate"]))
                                && s["candidate"]["target"] == ev["targetSha"])?;
                            delivered = Some(state["candidate"]["folder"].as_str()?);
                        } else if agent.worktree_path.as_deref() != ev["folder"].as_str() {
                            return None;
                        }
                    } else if project_folder.as_deref() != ev["folder"].as_str() {
                        return None;
                    }
                }
                Some(render_proof(&agent.agent_id, c, &mut snapshot, delivered))
            });
            // Keep the link opened by an earlier visit when the file changed
            // without a new run. Only the historical version was verified.
            let (current_proof, old_version) = match version {
                Some(p) if p["resources"].as_array().is_some_and(|files| files.iter().all(|f|
                    f["now"] == "same" || (f["now"] == "missing" && f["change"] == "deleted")
                )) => (Some(p), None),
                other => (None, other),
            };
            let status = current_status(agent, current_proof.is_some());
            counts[status] = json!(counts[status].as_u64().unwrap_or(0) + 1);
            let mut previous = Vec::with_capacity(turns.len());
            if let Some(proof) = old_version {
                previous.push(json!({"attempt": attempt, "runId": proof["runId"],
                    "status": "verified", "proof": proof}));
            }
            previous.extend(turns.iter()
                .filter(|t| t.turn_no < attempt)
                .rev()
                .map(|t| {
                    let pass = pass_of(t);
                    json!({"attempt": t.turn_no, "runId": t.run_id, "status": earlier_status(t, pass.is_some(), failed_check(t).is_some()),
                        "proof": pass.map(|c| render_proof(&agent.agent_id, c, &mut snapshot, None))})
                }));
            let run = turns.last().map(|t| &t.run_id);
            let latest = turns.last();
            let tests = latest.map(|turn| tests_for(turn, by_turn.get(&attempt).copied(), current_proof.is_some()));
            let mut worker = json!({
                "tests": tests,
                "reportStatus": latest.and_then(|t| t.report.as_ref()).and_then(|r| r["status"].as_str()),
                "agentId": agent.agent_id, "title": agent.title, "conversationId": agent.conversation_id,
                "attempt": attempt, "runId": run, "status": status,
                "proof": current_proof,
                "previous": previous,
            });
            // Its work ended and its check failed: said apart, the status is the run's.
            if let Some(check) = latest.and_then(failed_check).filter(|_| status == "reported") {
                worker["failedCheckId"] = json!(check);
            }
            workers.push(worker);
        }
        Ok(json!({"conclusion": conclusion, "counts": counts, "workers": workers,
            "work": {"startedAtMs": started_at_ms, "endedAtMs": ended_at_ms, "workedMs": time_worked(worked)}}))
    }
}

/// How long at least one agent was working: turns side by side count once, and
/// the hours between two rounds (or with the app closed) do not count.
fn time_worked(mut turns: Vec<(i64, i64)>) -> Option<i64> {
    turns.sort_unstable();
    let mut until = turns.first()?.0;
    let mut total = 0;
    for (from, to) in turns {
        total += (to - from.max(until)).max(0);
        until = until.max(to);
    }
    Some(total)
}

#[cfg(test)]
#[test]
fn the_time_worked_leaves_out_the_pause_between_two_rounds() {
    let minute = 60_000;
    assert_eq!(time_worked(vec![]), None);
    // Three agents side by side for 2 minutes, then one more minute an hour and a half later.
    let turns = vec![(92 * minute, 93 * minute), (0, 2 * minute), (0, minute), (minute, 2 * minute)];
    assert_eq!(time_worked(turns), Some(3 * minute));
}
