//! n10-G2b: an agent's zone (G2b.1, G2b.2). A list of folders or files,
//! relative to the project folder, where the Coordinator asks the agent to
//! work. It is a promise, never a barrier (G2b.4): the app cannot stop a CLI
//! writing elsewhere and does not try. It lets agents without a copy of their
//! own work at once in one folder (since 24 Nov 2026 every agent does),
//! and it scopes the run's turn in the journal (undo, restore, what changed
//! outside). Nothing here names a kind of project.

/// At most this many paths in one zone.
pub const ZONE_MAX_PATHS: usize = 20;
/// The longest path in a zone, in characters.
pub const ZONE_PATH_MAX: usize = 260;

/// A path the Coordinator gave, as the app keeps it: `/` between parts, no
/// `.` part, no trailing `/`. `Err` says what is wrong, in one sentence.
pub fn clean_path(raw: &str) -> Result<String, String> {
    let text = raw.trim().replace('\\', "/");
    if text.is_empty() || text.chars().count() > ZONE_PATH_MAX {
        return Err(format!("Each zone path needs 1 to {ZONE_PATH_MAX} characters."));
    }
    if text.contains(['*', '?', '[', ']']) {
        return Err(format!("A zone names folders or files, without patterns: \"{raw}\" has *, ? or []. Write the folders or files themselves."));
    }
    let bytes = text.as_bytes();
    if text.starts_with('/') || (bytes.len() >= 2 && bytes[1] == b':') || text.starts_with("~") {
        return Err(format!("A zone path is relative to the project folder: \"{raw}\" is not."));
    }
    let mut parts = vec![];
    for part in text.split('/') {
        match part {
            "" | "." => continue,
            ".." => return Err(format!("A zone stays inside the project folder: \"{raw}\" goes above it.")),
            part if part.chars().any(char::is_control) => return Err(format!("\"{raw}\" is not a path.")),
            part => parts.push(part),
        }
    }
    let Some(first) = parts.first() else {
        return Err("Each zone path names a folder or a file; for the whole folder, leave zone out.".into());
    };
    if [".creator", ".creator-worktrees", ".git"].iter().any(|own| first.eq_ignore_ascii_case(own)) {
        return Err(format!("\"{raw}\" is the app's or Git's own folder, not a zone."));
    }
    Ok(parts.join("/"))
}

/// `zone` of one agent of `missions_start_agents`: absent or null is the
/// whole folder (an empty list); otherwise a list of paths, each cleaned.
pub fn parse_zone(value: Option<&serde_json::Value>) -> Result<Vec<String>, String> {
    use serde_json::Value;
    let items = match value {
        None | Some(Value::Null) => return Ok(vec![]),
        Some(Value::Array(items)) if !items.is_empty() && items.len() <= ZONE_MAX_PATHS => items,
        Some(_) => return Err(format!(
            "zone is a list of 1 to {ZONE_MAX_PATHS} folders or files relative to the project folder (for example [\"docs\"]), or left out for the whole folder."
        )),
    };
    let mut zone: Vec<String> = vec![];
    for item in items {
        let Some(raw) = item.as_str() else {
            return Err("Each zone path is text.".into());
        };
        let path = clean_path(raw)?;
        if !zone.iter().any(|kept| covers(kept, &path)) {
            zone.retain(|kept| !covers(&path, kept));
            zone.push(path);
        }
    }
    zone.sort();
    Ok(zone)
}

fn parts(path: &str) -> Vec<String> {
    path.replace('\\', "/").split('/').filter(|p| !p.is_empty() && *p != ".").map(str::to_lowercase).collect()
}

/// Whether `outer` is `inner` or one of its folders, by path parts and
/// without letter case (`src/a` covers `Src/A/b`, not `src/ab`).
pub fn covers(outer: &str, inner: &str) -> bool {
    let (outer, inner) = (parts(outer), parts(inner));
    outer.len() <= inner.len() && outer.iter().zip(&inner).all(|(a, b)| a == b)
}

/// G2b.2: two zones overlap when a path of one is a path of the other or one
/// of its folders. An empty zone is the whole folder, so it overlaps any.
pub fn overlaps(a: &[String], b: &[String]) -> bool {
    a.is_empty() || b.is_empty() || a.iter().any(|x| b.iter().any(|y| covers(x, y) || covers(y, x)))
}

/// Whether `path` is inside `zone` (an empty zone is the whole folder).
pub fn contains(zone: &[String], path: &str) -> bool {
    zone.is_empty() || zone.iter().any(|z| covers(z, path))
}

/// The zone the Coordinator gave `agent_id` (empty: the whole folder).
pub fn zone_of(project: &crate::model::Project, agent_id: &str) -> Vec<String> {
    project.settings.agent_zones.get(agent_id).cloned().unwrap_or_default()
}
