//! What an agent's own CLI put in its context besides the project memory
//! (Sol's test of 24 Nov 2026, item 6). Claude Code loads its own memory
//! index (`<config>/projects/<folder>/memory/MEMORY.md`) and the folder's
//! instruction files into every session by itself, and an agent may read
//! more notes from that memory folder on command. The app never cuts what
//! the CLI loads (native rule: each agent is 1:1 its CLI); the Memory view
//! shows it, so the screen tells the truth.
//!
//! The source is the CLI's own session file (one JSON object per line):
//! - `{"type":"attachment","attachment":{"type":"instructions","files":[{"path","type"}]}}`
//!   is a file the CLI loaded by itself (`type` is its kind, e.g. `AutoMem`);
//! - an assistant `tool_use` that reads a file (`file_path`, `path`, `pattern`)
//!   or runs a command naming a CLI memory folder is a note read on command.

use serde_json::Value;
use std::io::BufRead;
use std::path::Path;

/// How a file came into the agent's context.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum How {
    /// The CLI loaded it by itself at the start of a session.
    Loaded,
    /// The agent read it with a tool during its work.
    Read,
}

impl How {
    pub fn as_str(self) -> &'static str {
        match self {
            How::Loaded => "loaded",
            How::Read => "read",
        }
    }
}

/// One file, as the session file names it.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Seen {
    pub how: How,
    /// `/` separators, as written.
    pub path: String,
}

/// At most this many files are kept from one session.
pub const MAX_PER_SESSION: usize = 100;
/// A line longer than this is skipped unread (a pasted file, a long answer).
const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;

fn slashes(path: &str) -> String {
    path.trim().replace('\\', "/")
}

/// The memory folder a path is in: `.../projects/<one folder>/memory`, the
/// place Claude Code keeps its own notes under its config folder.
fn memory_folder_of(path: &str) -> Option<String> {
    let path = slashes(path);
    let lower = path.to_lowercase();
    let mut from = 0;
    while let Some(at) = lower[from..].find("/projects/") {
        let start = from + at + "/projects/".len();
        let rest = &lower[start..];
        if let Some(slash) = rest.find('/') {
            let after = &rest[slash + 1..];
            if after == "memory" || after.starts_with("memory/") {
                return Some(path[..start + slash + 1 + "memory".len()].to_owned());
            }
        }
        from = start;
    }
    None
}

/// The files a shell command reads from a memory folder it names: each
/// `*.md` token of the command, in the folder; the folder alone when it names
/// none.
fn read_by_command(command: &str) -> Vec<String> {
    let mut found = vec![];
    let tokens: Vec<String> = command
        .split(|c: char| c.is_whitespace() || matches!(c, ';' | '&' | '|' | '"' | '\'' | '(' | ')' | '<' | '>'))
        .filter(|t| !t.is_empty())
        .map(slashes)
        .collect();
    let folders: Vec<String> = tokens.iter().filter_map(|t| memory_folder_of(t)).collect();
    let Some(folder) = folders.first() else { return found };
    for token in &tokens {
        if !token.to_lowercase().ends_with(".md") {
            continue;
        }
        if memory_folder_of(token).is_some() {
            found.push(token.clone());
        } else if !token.contains('/') {
            found.push(format!("{folder}/{token}"));
        }
    }
    if found.is_empty() {
        found.push(folder.clone());
    }
    found
}

fn tool_reads(block: &Value) -> Vec<String> {
    let input = &block["input"];
    let mut out = vec![];
    for key in ["file_path", "path", "notebook_path"] {
        if let Some(path) = input[key].as_str() {
            if memory_folder_of(path).is_some() {
                out.push(slashes(path));
            }
        }
    }
    if let Some(command) = input["command"].as_str() {
        out.extend(read_by_command(command));
    }
    out
}

/// The files one session file shows, in the order they first appear, each
/// once (a file loaded and later read stays `Loaded`).
pub fn from_session(reader: impl BufRead) -> Vec<Seen> {
    let mut seen: Vec<Seen> = vec![];
    let add = |how: How, path: String, seen: &mut Vec<Seen>| {
        if path.is_empty() || seen.len() >= MAX_PER_SESSION {
            return;
        }
        let key = path.to_lowercase();
        if !seen.iter().any(|s| s.path.to_lowercase() == key) {
            seen.push(Seen { how, path });
        }
    };
    for line in reader.split(b'\n') {
        let Ok(line) = line else { break };
        if line.len() > MAX_LINE_BYTES || line.is_empty() {
            continue;
        }
        let Ok(row) = serde_json::from_slice::<Value>(&line) else { continue };
        let attachment = &row["attachment"];
        if attachment["type"] == "instructions" {
            for file in attachment["files"].as_array().into_iter().flatten() {
                if let Some(path) = file["path"].as_str() {
                    add(How::Loaded, slashes(path), &mut seen);
                }
            }
            continue;
        }
        if row["type"] != "assistant" {
            continue;
        }
        for block in row["message"]["content"].as_array().into_iter().flatten() {
            if block["type"] == "tool_use" {
                for path in tool_reads(block) {
                    add(How::Read, path, &mut seen);
                }
            }
        }
    }
    seen
}

/// The session files of these sessions under a Claude config folder:
/// `<config>/projects/<any folder>/<session id>.jsonl`.
pub fn session_files(config_dir: &Path, session_ids: &[String]) -> Vec<std::path::PathBuf> {
    let Ok(entries) = std::fs::read_dir(config_dir.join("projects")) else { return vec![] };
    let folders: Vec<std::path::PathBuf> = entries.filter_map(Result::ok).map(|e| e.path()).filter(|p| p.is_dir()).collect();
    let mut out = vec![];
    for id in session_ids {
        let valid = !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-');
        if !valid {
            continue;
        }
        if let Some(file) = folders.iter().map(|f| f.join(format!("{id}.jsonl"))).find(|f| f.is_file()) {
            out.push(file);
        }
    }
    out
}

/// Every file these sessions show, each once: loaded ones first, then the
/// ones read, in their order. Files under `exclude` (the project memory the
/// view already lists) are left out.
pub fn merge(sessions: &[Vec<Seen>], exclude: Option<&Path>) -> Vec<Seen> {
    let skip = exclude.map(|p| slashes(&p.to_string_lossy()).to_lowercase());
    let mut all: Vec<Seen> = vec![];
    for how in [How::Loaded, How::Read] {
        for seen in sessions.iter().flatten().filter(|s| s.how == how) {
            let key = seen.path.to_lowercase();
            if skip.as_deref().is_some_and(|skip| key.starts_with(skip)) {
                continue;
            }
            if !all.iter().any(|s| s.path.to_lowercase() == key) {
                all.push(seen.clone());
            }
        }
    }
    all
}

/// The app's record of the Claude sessions it ran (`claude-threads.json` in
/// its data folder): this workspace's session ids, by config folder.
pub fn workspace_sessions(profile_dir: &Path, workspace_id: &str, home: Option<&Path>) -> Vec<(std::path::PathBuf, Vec<String>)> {
    let Ok(text) = std::fs::read_to_string(profile_dir.join("claude-threads.json")) else { return vec![] };
    let Ok(store) = serde_json::from_str::<Value>(&text) else { return vec![] };
    let mut by_config: Vec<(std::path::PathBuf, Vec<String>)> = vec![];
    for record in store["records"].as_array().into_iter().flatten().filter(|r| r["workspaceId"] == workspace_id) {
        let Some(session) = record["sessionId"].as_str() else { continue };
        let config = match record["accountScope"]["configDir"].as_str().filter(|c| !c.trim().is_empty()) {
            Some(config) => std::path::PathBuf::from(config.trim()),
            None => match home {
                Some(home) => home.join(".claude"),
                None => continue,
            },
        };
        match by_config.iter_mut().find(|(c, _)| *c == config) {
            Some((_, ids)) if !ids.iter().any(|i| i == session) => ids.push(session.to_owned()),
            Some(_) => {}
            None => by_config.push((config, vec![session.to_owned()])),
        }
    }
    by_config
}

type Parsed = (u64, Option<std::time::SystemTime>, Vec<Seen>);

/// A session file read once per size and time: the Memory view reads it again
/// only when the CLI wrote to it.
fn read_session(file: &Path) -> Vec<Seen> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<std::path::PathBuf, Parsed>>> = std::sync::OnceLock::new();
    let Ok(meta) = std::fs::metadata(file) else { return vec![] };
    let stamp = (meta.len(), meta.modified().ok());
    let cache = CACHE.get_or_init(Default::default);
    if let Some((len, time, seen)) = cache.lock().unwrap_or_else(|p| p.into_inner()).get(file) {
        if (*len, *time) == stamp {
            return seen.clone();
        }
    }
    let Ok(handle) = std::fs::File::open(file) else { return vec![] };
    let seen = from_session(std::io::BufReader::new(handle));
    cache.lock().unwrap_or_else(|p| p.into_inner()).insert(file.to_path_buf(), (stamp.0, stamp.1, seen.clone()));
    seen
}

/// What the Memory view shows for a workspace: each file the agents' Claude
/// Code loaded by itself or read from its own memory, with how and the file's
/// last change (`null` when it is gone). Best effort: nothing readable is an
/// empty list.
pub fn for_workspace(profile_dir: &Path, workspace_id: &str, home: Option<&Path>, exclude: Option<&Path>) -> Vec<Value> {
    let mut sessions = vec![];
    for (config, ids) in workspace_sessions(profile_dir, workspace_id, home) {
        for file in session_files(&config, &ids) {
            sessions.push(read_session(&file));
        }
    }
    merge(&sessions, exclude)
        .into_iter()
        .map(|seen| {
            let updated = std::fs::metadata(&seen.path).ok().and_then(|m| m.modified().ok()).map(|t| chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
            let name = seen.path.rsplit('/').find(|p| !p.is_empty()).unwrap_or(&seen.path).to_owned();
            serde_json::json!({"how": seen.how.as_str(), "path": seen.path, "name": name, "updatedAt": updated})
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The lines of the real Coordinator session of Sol's test (24 Nov 2026),
    /// shortened: the CLI loads its MEMORY.md by itself, then the Coordinator
    /// reads four notes with one shell command.
    const SESSION: &str = r##"{"type":"user","message":{"role":"user","content":"Uita-te prin proiect"}}
{"parentUuid":"x","attachment":{"type":"instructions","files":[{"path":"C:\\Users\\dev\\.claude\\projects\\C--Users-dev-Desktop-Creator\\memory\\MEMORY.md","type":"AutoMem","content":"# Memory Index"}]},"type":"attachment"}
{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"cd \"C:/Users/dev/.claude/projects/C--Users-dev-Desktop-Creator/memory\" && cat project_release_117413_23n.md; echo ======; cat project_perf_23n.md"}}]}}
{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read","input":{"file_path":"C:\\Users\\dev\\.claude\\projects\\C--Users-dev-Desktop-Creator\\memory\\MEMORY.md"}}]}}
{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read","input":{"file_path":"C:\\Users\\dev\\Desktop\\SampleApp\\README.md"}}]}}
not json
{"parentUuid":"y","attachment":{"type":"instructions","files":[{"path":"C:\\Users\\dev\\.claude\\projects\\C--Users-dev-Desktop-Creator\\memory\\MEMORY.md","type":"AutoMem"}]},"type":"attachment"}
"##;

    #[test]
    fn the_cli_memory_loaded_by_itself_and_the_notes_read_on_command() {
        let seen = from_session(SESSION.as_bytes());
        let folder = "C:/Users/dev/.claude/projects/C--Users-dev-Desktop-Creator/memory";
        assert_eq!(
            seen,
            vec![
                Seen { how: How::Loaded, path: format!("{folder}/MEMORY.md") },
                Seen { how: How::Read, path: format!("{folder}/project_release_117413_23n.md") },
                Seen { how: How::Read, path: format!("{folder}/project_perf_23n.md") },
            ],
            "loaded once, read twice, a project file is not memory"
        );
    }

    #[test]
    fn a_command_on_the_folder_alone_names_the_folder() {
        assert_eq!(read_by_command("ls -la ~/.claude/projects/C--x/memory/"), vec!["~/.claude/projects/C--x/memory".to_owned()]);
        assert!(read_by_command("cat README.md").is_empty(), "no memory folder named");
        assert!(memory_folder_of("C:/w/projects/app/src/memory.rs").is_none(), "a file named memory is not the folder");
        assert!(memory_folder_of("/home/a/.claude/projects/x/memory/a.md").is_some());
    }

    #[test]
    fn merged_sessions_put_loaded_first_and_leave_out_the_project_memory() {
        let a = vec![Seen { how: How::Read, path: "C:/c/projects/p/memory/a.md".into() }];
        let b = vec![
            Seen { how: How::Loaded, path: "C:/c/projects/p/memory/MEMORY.md".into() },
            Seen { how: How::Read, path: "C:/c/projects/p/memory/A.md".into() },
            Seen { how: How::Loaded, path: "C:/data/project-memory/x/docs/project-memory/MEMORY.md".into() },
        ];
        let merged = merge(&[a, b], Some(Path::new("C:\\data\\project-memory\\x")));
        assert_eq!(merged.iter().map(|s| (s.how, s.path.as_str())).collect::<Vec<_>>(), vec![
            (How::Loaded, "C:/c/projects/p/memory/MEMORY.md"),
            (How::Read, "C:/c/projects/p/memory/a.md"),
        ]);
    }

    #[test]
    fn a_workspace_shows_what_its_sessions_loaded_and_read() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("claude-home");
        let folder = config.join("projects").join("C--p");
        let memory = folder.join("memory");
        std::fs::create_dir_all(&memory).unwrap();
        std::fs::write(memory.join("MEMORY.md"), "# Memory Index\n").unwrap();
        let index = slashes(&memory.join("MEMORY.md").to_string_lossy());
        let session = format!(
            "{{\"attachment\":{{\"type\":\"instructions\",\"files\":[{{\"path\":{},\"type\":\"AutoMem\"}}]}},\"type\":\"attachment\"}}\n\
{{\"type\":\"assistant\",\"message\":{{\"content\":[{{\"type\":\"tool_use\",\"name\":\"Bash\",\"input\":{{\"command\":{}}}}}]}}}}\n",
            serde_json::json!(index),
            serde_json::json!(format!("cat {}/old_note.md", slashes(&memory.to_string_lossy())))
        );
        std::fs::write(folder.join("11111111-2222-3333-4444-555555555555.jsonl"), session).unwrap();
        let profile = dir.path().join("profile");
        std::fs::create_dir_all(&profile).unwrap();
        std::fs::write(profile.join("claude-threads.json"), serde_json::json!({"records": [
            {"workspaceId": "cws_a", "sessionId": "11111111-2222-3333-4444-555555555555", "accountScope": {"configDir": config}},
            {"workspaceId": "cws_other", "sessionId": "66666666-2222-3333-4444-555555555555", "accountScope": {"configDir": config}},
        ]}).to_string()).unwrap();
        let shown = for_workspace(&profile, "cws_a", None, None);
        assert_eq!(shown.len(), 2, "{shown:?}");
        assert_eq!((shown[0]["how"].as_str(), shown[0]["name"].as_str()), (Some("loaded"), Some("MEMORY.md")));
        assert!(shown[0]["updatedAt"].is_string(), "the file is there: its date");
        assert_eq!((shown[1]["how"].as_str(), shown[1]["name"].as_str()), (Some("read"), Some("old_note.md")));
        assert!(shown[1]["updatedAt"].is_null(), "a note that is gone has no date");
        assert!(for_workspace(&profile, "cws_none", None, None).is_empty());
    }

    #[test]
    fn session_files_are_found_by_id_in_any_project_folder() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("projects").join("C--Users-x");
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("aa0c299b-31b7-467b-9ea0-2c800f597672.jsonl"), SESSION).unwrap();
        let ids = vec!["aa0c299b-31b7-467b-9ea0-2c800f597672".to_owned(), "../evil".to_owned(), "missing".to_owned()];
        let found = session_files(dir.path(), &ids);
        assert_eq!(found, vec![folder.join("aa0c299b-31b7-467b-9ea0-2c800f597672.jsonl")]);
    }
}
