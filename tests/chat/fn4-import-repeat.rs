//! Importing the same Claude Code and Codex history again never duplicates it
//! (20 Nov 2026, step 2, provider + session dedupe): a second and a
//! third import of unchanged files add nothing, and a message the CLI wrote
//! in between lands once, in the conversation that already exists.
use codevalanche_conversations::{
    imports::{ImportService, SourceRoots},
    Context, ProjectsContext,
};
use std::{
    path::Path,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
};

fn root() -> tempfile::TempDir {
    let root = std::env::var_os("FN4_TEST_ROOT").expect("FN4_TEST_ROOT required");
    tempfile::tempdir_in(root).expect("create isolated import profile")
}

fn service(path: &Path) -> ImportService {
    let ids = Arc::new(AtomicUsize::new(1));
    let ctx = Context::with_ids(
        ProjectsContext {
            storage_root: path.join("workspaces"),
            profile_dir: path.join("profile"),
            home_dir: path.join("home"),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: "2026-10-29T12:00:00.000Z".into(),
            authorization: None,
        },
        Arc::new(move || format!("00000000-0000-4000-8000-{:012x}", ids.fetch_add(1, Ordering::SeqCst))),
    );
    ImportService::new(
        ctx,
        SourceRoots {
            claude: path.join("claude"),
            codex: path.join("codex"),
            cursor_user: path.join("cursor"),
            temporary: path.join("tmp"),
            working_directory: None,
            max_session_file_bytes: 1024 * 1024,
        },
    )
}

const CLAUDE: &str = concat!(
    "{\"type\":\"user\",\"uuid\":\"u1\",\"timestamp\":\"2026-10-29T10:00:00.000Z\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"fix the login form\"}]}}\n",
    "{\"type\":\"assistant\",\"uuid\":\"a1\",\"timestamp\":\"2026-10-29T10:00:05.000Z\",\"message\":{\"role\":\"assistant\",\"model\":\"claude-x\",\"content\":[{\"type\":\"text\",\"text\":\"Fixed.\"}]}}\n",
);
const CLAUDE_MORE: &str = "{\"type\":\"user\",\"uuid\":\"u2\",\"timestamp\":\"2026-10-29T10:01:00.000Z\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"now add a test\"}]}}\n";
const CODEX: &str = concat!(
    "{\"type\":\"session_meta\",\"payload\":{\"id\":\"codex-repeat\"}}\n",
    "{\"type\":\"response_item\",\"timestamp\":\"2026-10-29T10:00:00.000Z\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"rename the button\"}]}}\n",
    "{\"type\":\"response_item\",\"timestamp\":\"2026-10-29T10:00:04.000Z\",\"payload\":{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"Renamed.\"}]}}\n",
);
const CODEX_MORE: &str = "{\"type\":\"response_item\",\"timestamp\":\"2026-10-29T10:02:00.000Z\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"and the label\"}]}}\n";

/// Every imported conversation in every project, with its message bodies.
fn imported(service: &ImportService) -> Vec<(String, Vec<String>)> {
    let mut out = Vec::new();
    for workspace in codevalanche_projects::registry::list(&service.ctx.projects).unwrap() {
        let wid = workspace["id"].as_str().unwrap().to_owned();
        for row in codevalanche_conversations::conversations::list(&service.ctx, &wid, "all").unwrap() {
            let cid = row["id"].as_str().unwrap();
            let bodies = codevalanche_conversations::messages::list(&service.ctx, &wid, cid)
                .unwrap()
                .into_iter()
                .map(|m| m.body.to_string())
                .collect();
            out.push((row["title"].as_str().unwrap_or("").to_owned(), bodies));
        }
    }
    out.sort();
    out
}

#[test]
fn importing_claude_and_codex_again_adds_nothing_and_new_messages_land_once() {
    let dir = root();
    let service = service(dir.path());
    std::fs::create_dir_all(dir.path().join("claude/projects-demo")).unwrap();
    std::fs::create_dir_all(dir.path().join("codex/2026/10/29")).unwrap();
    let claude = dir.path().join("claude/projects-demo/session-repeat.jsonl");
    let codex = dir.path().join("codex/2026/10/29/rollout-repeat.jsonl");
    std::fs::write(&claude, CLAUDE).unwrap();
    std::fs::write(&codex, CODEX).unwrap();

    let runs = service.run(None, "manual").unwrap();
    assert_eq!(runs.iter().map(|r| r.conversations_imported).sum::<usize>(), 2, "{runs:?}");
    let first = imported(&service);
    assert_eq!(first.len(), 2, "one conversation per CLI session: {first:?}");
    assert_eq!(first.iter().map(|(_, m)| m.len()).sum::<usize>(), 4, "{first:?}");

    for _ in 0..2 {
        let runs = service.run(None, "manual").unwrap();
        assert!(runs.iter().all(|r| r.error.is_none() && r.conversations_imported == 0 && r.messages_imported == 0), "{runs:?}");
        assert_eq!(imported(&service), first, "an unchanged second import must add nothing");
    }

    let append = |path: &Path, line: &str| {
        use std::io::Write;
        std::fs::OpenOptions::new().append(true).open(path).unwrap().write_all(line.as_bytes()).unwrap();
    };
    append(&claude, CLAUDE_MORE);
    append(&codex, CODEX_MORE);
    let runs = service.run(None, "manual").unwrap();
    assert_eq!(runs.iter().map(|r| r.messages_imported).sum::<usize>(), 2, "the appended lines are read again: {runs:?}");
    service.run(None, "manual").unwrap();
    let after = imported(&service);
    assert_eq!(after.len(), 2, "new messages go to the existing conversations: {after:?}");
    let bodies: Vec<&String> = after.iter().flat_map(|(_, m)| m).collect();
    assert_eq!(bodies.len(), 6, "{after:?}");
    for text in ["now add a test", "and the label"] {
        assert_eq!(bodies.iter().filter(|b| b.as_str() == text).count(), 1, "{text} imported once: {after:?}");
    }
}
