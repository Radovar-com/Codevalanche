//! The line a merge leaves in the coordinator chat.
use super::*;

#[cfg(test)]
#[path = "line_tests.rs"]
mod tests;

/// What the owner can do on the card, only what is possible now (K13.3). The
/// screen's card offers the same (`codevalancheStudioMergeCardModel.ts`); both
/// answer `tests/fixtures/contracts/merge-actions-shared-cases.json`.
fn owner_actions(kind: &str, merge: &Value, other_agent: bool) -> Vec<&'static str> {
    let reason = merge["reason"].as_str().unwrap_or_default();
    let held = |test: &dyn Fn(&Value) -> bool| merge["held"].as_array().is_some_and(|rows| rows.iter().any(test));
    match kind {
        "ready" => vec!["merge_deliver", "merge_decline"],
        // What starts programs changed outside the project, or nothing was kept:
        // only the owner's "Merge with them" accepts it (round 3, H3/H4/H7).
        // A list that could not be shown whole is never accepted (RV2 round 4).
        "held" if merge["whole"] != true && (matches!(reason, "outside" | "nobase") || held(&|row| row["programs"] == true)) => vec!["merge_decline"],
        "held" if matches!(reason, "outside" | "nobase") => vec!["merge_with", "merge_decline"],
        // Outside the agent's copy it may be the owner's own: never left out (RV2 round 6, V1).
        "held" if held(&|row| row["programs"] == true && row["shared"] != false) => vec!["merge_with", "merge_decline"],
        "held" => vec!["merge_without", "merge_with", "merge_decline"],
        "waiting" | "conflict" if reason == "conflict" || kind == "conflict" => {
            let mut actions = if other_agent { vec!["merge_coordinator", "merge_this", "merge_other", "merge_mine"] } else { vec!["merge_coordinator", "merge_mine"] };
            if kind == "waiting" && !other_agent {
                actions.push("merge_cancel");
            }
            actions
        }
        "stuck" | "waiting" => vec!["merge_retry", "merge_cancel"],
        "undone" | "declined" => vec!["merge_again"],
        "delivered" | "merged" => vec!["merge_undo"],
        _ => vec![],
    }
}

impl Missions {
    /// One line in the coordinator chat, and a quiet note for its next wake.
    /// Only from what is owed (`owed.rs`): `at` and `key` are the line's own,
    /// so it is the same line however many times it is tried.
    pub(crate) fn merge_line(&self, project: &Project, agent: &Agent, kind: &str, merge: &Value, at: i64, key_owed: String) -> MissionsResult<()> {
        let reason = merge["reason"].as_str().unwrap_or_default();
        let key = match kind {
            "delivered" | "merged" => "merged",
            "waiting" if reason == "conflict" => "mergeConflict",
            "conflict" => "mergeConflict",
            "waiting" => "mergeWaiting",
            "owner" => "mergeYours",
            "resolving" => "mergeResolving",
            "held" => "mergeHeld",
            "undone" => "mergeUndone",
            "ready" => "mergeReady",
            "declined" => "mergeDeclined",
            "stuck" => "mergeStuck",
            "stale" => "mergeStale",
            _ => "mergeFailed",
        };
        // N04: a team's conflict is with another agent's work, not with a branch.
        let with = if matches!(key, "mergeConflict" | "mergeResolving" | "mergeYours") { self.conflict_titles(merge)? } else { None };
        let actions = owner_actions(kind, merge, with.is_some());
        let data = json!({"branch": merge["branch"], "target": with.as_deref().map_or_else(|| merge["target"].clone(), |w| json!(w)), "files": merge["files"], "reason": merge["reason"],
            "held": merge["held"], "remade": merge["remade"], "actions": actions, "teamRevision": merge["teamRevision"]});
        let mut post_id = format!("{key}:{}:{at}", agent.agent_id);
        if let Some(revision) = merge["teamRevision"].as_str() {
            post_id.push_str(&format!(":{revision}"));
        }
        let message_id = format!("agent-coordination:missions:{}", hex(&format!("{}\0{post_id}", project.workspace_id), 32));
        let row = format!("[codevalanche:missions.{key}] {data}");
        self.ports.post(project, &message_id, &text::row_body(agent, "", &row))?;
        self.store.record_post_with_wake(&post_id, &project.workspace_id, &agent.agent_id, None, key, &message_id, None)?;
        let (branch, target) = (merge["branch"].as_str().unwrap_or_default(), with.as_deref().or(merge["target"].as_str()).unwrap_or_default());
        let files = merge["files"].as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join(", ");
        let note = match key {
            "merged" => format!("\"{}\" is merged: its work is one commit on \"{target}\", locally (not pushed).", agent.title),
            "mergeReady" if merge["remade"] == true => format!("\"{}\": \"{target}\" moved on after its check, so its work was made again on top of it as one commit, ready to merge. Check it again: a passed check merges it by itself. Do not merge it yourself.", agent.title),
            "mergeReady" => format!("\"{}\" is verified and ready to merge into \"{target}\" as one commit. It waits for the owner's \"Merge\" on the card. Do not merge it yourself.", agent.title),
            "mergeConflict" if with.is_some() => format!("\"{}\" and \"{target}\" changed the same thing in different ways ({files}); nothing was merged. The owner chooses: you bring them together, one of the two is kept, or they do it themselves.", agent.title),
            "mergeConflict" => format!("\"{}\": its branch \"{branch}\" conflicts with \"{target}\" ({files}); nothing was merged. The owner chooses who resolves it.", agent.title),
            "mergeWaiting" => match reason {
                "identity" => format!("\"{}\" waits to be merged: git has no name and email set (user.name, user.email), and the app never invents one. Ask the owner to set them; it is tried again by itself after.", agent.title),
                "base_moved" => format!("\"{}\" waits to be merged: the project folder is not on \"{target}\", the branch its copy was made from. It is tried again by itself once it is back.", agent.title),
                "target_advanced" => format!("\"{}\" was not merged: \"{target}\" moved on since it was checked. Check it again; nothing was changed.", agent.title),
                "untracked_collision" | "ignored_collision" => format!("\"{}\" waits to be merged: it would overwrite files of the owner that git does not track ({files}). Nothing was changed. Tell the owner; it is tried again by itself once they are moved aside.", agent.title),
                _ => format!("\"{}\" waits to be merged: the owner has unsaved changes in files it changes ({files}). Nothing was changed; it is tried again by itself.", agent.title),
            },
            "mergeStuck" => format!("\"{}\" has waited more than 10 minutes on the owner's unsaved changes ({files}). The owner chooses: try again, or give up the merge.", agent.title),
            "mergeHeld" => match reason {
                "hooks" => format!("\"{}\" was NOT merged: git hooks or the settings that start programs changed ({files}), by an agent or by the owner; they would run with the owner's rights. Nothing was committed. Only the owner may choose; never merge it yourself, and never say the agent did it.", agent.title),
                "outside" => format!("\"{}\" was NOT merged: the owner's own git settings outside this project changed since the project's reference was kept ({files}), for example a tool they installed. Nothing was committed. If the change is theirs, \"Merge with them\" merges it; never merge it yourself.", agent.title),
                "nobase" => format!("\"{}\" was NOT merged: it started before this version of the app, so nothing was kept to compare what starts programs in git against. Nothing was committed. The owner checks it and chooses \"Merge with them\" or declines; never merge it yourself.", agent.title),
                "committed" => format!("\"{}\" was NOT merged: a commit on its branch holds files that look secret, too large, or new build output ({files}), even if a later commit removed them. Nothing was merged. The owner chooses on the card; never merge it yourself.", agent.title),
                _ => format!("\"{}\" was NOT merged: its work holds files that look secret, too large, or new build output ({files}). Nothing was committed. The owner chooses on the card; never commit them yourself.", agent.title),
            },
            "mergeUndone" => format!("The owner undid the merge of \"{}\" into \"{target}\"; its branch \"{branch}\" is kept. It is not merged again unless the owner asks.", agent.title),
            "mergeDeclined" => format!("The owner chose not to merge \"{}\". It is not merged again unless the owner asks.", agent.title),
            "mergeStale" => format!("\"{}\" was not merged: its work changed since it was checked, or it has a turn starting. Its check no longer counts; check it again when it has answered.", agent.title),
            "mergeYours" => format!("The owner resolves the conflict of \"{}\" themselves; do not merge it.", agent.title),
            "mergeResolving" => format!("The owner let you handle the conflict of \"{}\": it now merges \"{target}\" into its branch and resolves it. When it answers, verify it again.", agent.title),
            _ => format!("\"{}\" could not be merged: {}", agent.title, merge["note"].as_str().unwrap_or_default()),
        };
        let (ws, from, event) = (project.workspace_id.clone(), format!("{KIND_PREFIX}{}", agent.agent_id), event_of_merge(key, reason));
        self.store.transaction(move |conn, now| {
            if owed::settle(conn, &ws, &key_owed)? {
                crate::store::insert_event_row(conn, &ws, crate::model::COORDINATOR, &from, &note, Some(event), now)?;
            }
            Ok(())
        })
    }
}
