//! The deletion guard answers the hook payloads recorded from real Codex on
//! Windows: 0.174.0, 0.177.3 and 0.179.0 name the folder the command runs in,
//! 0.156.1 names the turn's. A delete inside the project runs, one outside
//! never does.
use codevalanche_agent_process::codex_delete_guard::{ADDED_FOLDER, ARGUMENT, COMMAND_FOLDER, REASON, REFUSAL, REFUSED};
use std::{
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

struct Fixture {
    root: tempfile::TempDir,
    project: PathBuf,
}

fn fixture() -> Fixture {
    let root = tempfile::tempdir().unwrap();
    let project = root.path().join("project");
    std::fs::create_dir_all(project.join("sub")).unwrap();
    std::fs::create_dir_all(root.path().join("home/sessions")).unwrap();
    for file in [root.path().join("outside.txt"), project.join("inside.txt")] {
        std::fs::write(file, "probe").unwrap();
    }
    Fixture { root, project }
}

/// Whether the guard refuses `command`; `record` is the call Codex wrote down.
fn refuses(f: &Fixture, command_folder: bool, id: &str, hook_cwd: &Path, command: &str, record: serde_json::Value) -> bool {
    asked(f, "Bash", command_folder, id, hook_cwd, command, record)
}

fn asked(f: &Fixture, tool: &str, command_folder: bool, id: &str, hook_cwd: &Path, command: &str, record: serde_json::Value) -> bool {
    asked_with(f, &[], tool, command_folder, id, hook_cwd, command, record)
}

#[allow(clippy::too_many_arguments)]
fn asked_with(f: &Fixture, added: &[&Path], tool: &str, command_folder: bool, id: &str, hook_cwd: &Path, command: &str, record: serde_json::Value) -> bool {
    let transcript = f.root.path().join("home/sessions/rollout.jsonl");
    std::fs::write(&transcript, format!("{}\n", serde_json::json!({"type":"response_item","payload":record}))).unwrap();
    let mut guard = Command::new(env!("CARGO_BIN_EXE_codevalanche-agent-process-host"));
    guard.arg(ARGUMENT).arg(&f.project);
    if command_folder {
        guard.arg(COMMAND_FOLDER);
    }
    for added in added {
        guard.arg(ADDED_FOLDER).arg(added);
    }
    let mut guard = guard
        .env("CODEX_HOME", f.root.path().join("home"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let hook = serde_json::json!({
        "hook_event_name": "PreToolUse", "tool_name": tool, "tool_use_id": id, "cwd": hook_cwd,
        "transcript_path": transcript, "tool_input": {"command": command},
    });
    guard.stdin.take().unwrap().write_all(hook.to_string().as_bytes()).unwrap();
    let said = guard.wait_with_output().unwrap();
    let (code, told) = (said.status.code(), String::from_utf8(said.stderr).unwrap());
    let said = String::from_utf8(said.stdout).unwrap();
    assert!(said.trim().is_empty() || said.trim() == REFUSAL, "{said}");
    let refused = !said.trim().is_empty();
    // Outside Windows Codex reads the answer from the code and from stderr.
    let speaks = refused && !cfg!(windows);
    assert_eq!((code, told.trim()), (Some(if speaks { REFUSED } else { 0 }), if speaks { REASON } else { "" }));
    refused
}

fn direct(command: &str, workdir: Option<&str>) -> serde_json::Value {
    let arguments = serde_json::json!({"cmd": command, "workdir": workdir}).to_string();
    serde_json::json!({"type":"function_call","name":"exec_command","call_id":"c1","arguments":arguments})
}

/// The folders the person added to the project are told after it.
#[test]
fn a_delete_in_an_added_folder_runs_and_its_neighbour_stays() {
    let f = fixture();
    let (added, other) = (f.root.path().join("shared lib"), f.root.path().join("other"));
    for folder in [&added, &other] {
        std::fs::create_dir_all(folder.join("dist")).unwrap();
    }
    let refused = |added: &[&Path], tool: &str, command: &str| asked_with(&f, added, tool, true, "c1", &f.project, command, direct(command, None));
    let patch = "*** Begin Patch\n*** Delete File: ../shared lib/dist/a.txt\n*** End Patch";
    for (tool, command) in [("Bash", "rm -r '../shared lib/dist'"), ("apply_patch", patch)] {
        assert!(refused(&[], tool, command), "{command}");
        assert!(!refused(&[&other, &added], tool, command), "{command}");
        assert!(refused(&[&other], tool, command), "{command}");
    }
    assert!(refused(&[&added], "Bash", "rm -r '../shared lib'"));
}

/// gpt-6 and gpt-5.6 run their commands nested in the `exec` tool: the hook's
/// id is not in the record.
#[test]
fn a_nested_command_deletes_in_the_project_and_never_outside() {
    let f = fixture();
    let nested = |cwd: &Path, command: &str| {
        let record = serde_json::json!({"type":"custom_tool_call","name":"exec","call_id":"c1","input":"await tools.exec_command({})"});
        refuses(&f, true, "exec-7e167745-b379-4515-a1c6-9647ce157322", cwd, command, record)
    };
    let sub = f.project.join("sub");
    assert!(!nested(&f.project, "rm inside.txt"));
    assert!(!nested(&f.project, &format!("rm '{}'", f.project.join("inside.txt").display())));
    assert!(!nested(&sub, "rm ../inside.txt"));
    assert!(nested(&f.project, "rm ../outside.txt"));
    assert!(nested(&sub, "rm ../../outside.txt"));
    assert!(nested(&f.project, &format!("rm '{}'", f.root.path().join("outside.txt").display())));
    assert!(nested(f.root.path(), "rm outside.txt"));
    assert!(nested(&f.project, "rm -rf ."));
    assert!(nested(Path::new("project"), "rm inside.txt"), "a folder that is not absolute proves nothing");
}

#[test]
fn a_relative_workdir_is_not_added_a_second_time() {
    let f = fixture();
    let sub = f.project.join("sub");
    let command = "rm ../../outside.txt";
    assert!(refuses(&f, true, "c1", &sub, command, direct(command, Some("sub"))));
    let command = "rm ../inside.txt";
    assert!(!refuses(&f, true, "c1", &sub, command, direct(command, Some("sub"))));
}

/// Without the flag the hook may name either folder.
#[test]
fn a_codex_of_unknown_age_deletes_only_what_both_folders_hold() {
    let f = fixture();
    let sub = f.project.join("sub");
    let command = "rm ../../outside.txt";
    for cwd in [&f.project, &sub] {
        assert!(refuses(&f, false, "c1", cwd, command, direct(command, Some("sub"))), "{cwd:?}");
    }
    assert!(!refuses(&f, false, "c1", &f.project, "rm inside.txt", direct("rm inside.txt", None)));
    assert!(!refuses(&f, false, "c1", &f.project, "rm file.txt", direct("rm file.txt", Some("sub"))));
}

/// `apply_patch` deletes and moves files without a shell.
#[test]
fn a_patch_removes_files_of_the_project_only() {
    let f = fixture();
    let patch = |body: &str| {
        let patch = format!("*** Begin Patch\n{body}\n*** End Patch");
        asked(&f, "apply_patch", true, "c1", &f.project, &patch, serde_json::Value::Null)
    };
    let absolute = f.root.path().join("outside.txt").display().to_string();
    for body in ["*** Delete File: ../outside.txt", &format!("*** Delete File: {absolute}"), "*** Add File: a.txt\n+a\n*** Delete File: sub/../../outside.txt",
        "*** Update File: ../outside.txt\n*** Move to: taken.txt\n@@\n-probe\n+probe"] {
        assert!(patch(body), "{body}");
    }
    for body in ["*** Delete File: inside.txt", "*** Delete File: sub/$types.{id}.ts", "*** Update File: inside.txt\n*** Move to: sub/moved.txt\n@@\n-probe\n+probe",
        "*** Add File: note.md\n+*** Delete File: ../outside.txt", "*** Update File: ../outside.txt\n@@\n-probe\n+edited"] {
        assert!(!patch(body), "{body}");
    }
    let shell = "apply_patch <<'E'\n*** Begin Patch\n*** Delete File: ../outside.txt\n*** End Patch\nE";
    assert!(refuses(&f, true, "c1", &f.project, shell, serde_json::Value::Null));
}
