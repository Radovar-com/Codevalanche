use super::*;
use crate::commands::{authorities::workspace_selection as authority, validation::Refusal};
use codevalanche_projects::studio::history::parse_schema;
use std::{cell::Cell, path::Path};

#[derive(Clone, Copy, Debug)]
pub(super) enum Fault { Rename, Omit, Retype }

#[derive(Clone, Copy, Default)]
struct Probe {
    count: usize,
    target: Option<(usize, Fault)>,
}

thread_local! {
    static PROBE: Cell<Option<Probe>> = const { Cell::new(None) };
}

pub(super) fn writing() -> Option<Fault> {
    PROBE.with(|cell| {
        let mut probe = cell.get()?;
        let index = probe.count;
        probe.count += 1;
        cell.set(Some(probe));
        probe.target.filter(|(target, _)| *target == index).map(|(_, fault)| fault)
    })
}

fn emit(write: &impl Fn() -> Value, target: Option<(usize, Fault)>) -> (Value, usize) {
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) { PROBE.set(None); }
    }
    assert!(PROBE.replace(Some(Probe { count: 0, target })).is_none());
    let _reset = Reset;
    let value = write();
    (value, PROBE.get().unwrap().count)
}

fn verify(command: &str, write: impl Fn() -> Value) -> usize {
    let contract = export();
    let schema = &contract["commands"][command];
    assert!(schema["anyOf"].is_array());
    let (original, count) = emit(&write, None);
    assert!(count > 0, "untyped {command}");
    assert_eq!(parse_schema(schema, &original).unwrap(), original);
    for index in 0..count {
        for fault in [Fault::Rename, Fault::Omit, Fault::Retype] {
            let (changed, _) = emit(&write, Some((index, fault)));
            assert_ne!(original, changed, "{command} {index} {fault:?}");
            assert!(parse_schema(schema, &changed).is_err(), "{command} {index} {fault:?}");
        }
    }
    count * 3
}

#[test]
fn selection_editor_writers() {
    use crate::commands::{list_workspace_editors, open_workspace_in_editor, reveal_workspace, ShellState};
    use tauri::{State, WebviewWindow};
    let _: fn(WebviewWindow, State<'_, ShellState>) -> EditorList = list_workspace_editors;
    let _: fn(WebviewWindow, State<'_, ShellState>, String, String) -> OpenReply = open_workspace_in_editor;
    let _: fn(WebviewWindow, State<'_, ShellState>, String) -> RevealReply = reveal_workspace;

    let list = "list_workspace_editors";
    let mut total = verify(list, || json!(EditorList::Installed {
        ok: Flag, editors: Editors(crate::contract::installed_workspace_editors(&|_| true)),
    }));
    total += verify(list, || json!(EditorList::Refused {
        ok: Flag, error: ListError(UnauthorizedSender.to_string()),
    }));
    assert_eq!(total, 12);

    let open = "open_workspace_in_editor";
    let mut total = verify(open, || json!(OpenReply::Opened { ok: Flag }));
    for error in [UnauthorizedSender, WorkspaceEditorRequestInvalid, WorkspaceEditorPathInvalid,
        WorkspaceEditorOpenFailed, WorkspaceEditorNotInstalled] {
        total += verify(open, || json!(OpenReply::Refused { ok: Flag, error: OpenError(error.to_string()) }));
    }
    assert_eq!(total, 33);

    let reveal = "reveal_workspace";
    let mut total = verify(reveal, || json!(RevealReply::Revealed { ok: Flag }));
    for error in [UnauthorizedSender, WorkspaceRevealRequestInvalid, WorkspaceRevealPathInvalid, WorkspaceRevealFailed] {
        total += verify(reveal, || json!(RevealReply::Refused { ok: Flag, error: RevealError(error.to_string()) }));
    }
    assert_eq!(total, 27);
}

#[test]
fn selection_folder_writers() {
    let path = Path::new("/fixture");
    for command in ["create_workspace_folder", "pick_workspace_folder", "pick_github_import_folder"] {
        let mut total = verify(command, authority::canceled);
        for reason in [crate::host_bridge::UNAUTHORIZED, MAIN_THREAD, PATH_INVALID, UNAVAILABLE] {
            total += verify(command, || authority::refused(reason));
        }
        for reason in [folders::REQUEST_INVALID, folders::RESULT_INVALID] {
            total += verify(command, || folders::refused(Refusal(reason)));
        }
        // The two pre-dispatch errors belong to the shared shim, outside this probe.
        for reason in [crate::host_bridge::UNAUTHORIZED, crate::host_bridge::AUTHORITY_UNAVAILABLE] {
            let old = Refusal(reason).to_value();
            assert_eq!(parse_schema(&export()["commands"][command], &old).unwrap(), old);
        }
        if command == "pick_github_import_folder" {
            total += verify(command, || authority::import_answer(path, Some(format!("p.{}", "s".repeat(43)))));
            total += verify(command, || authority::import_answer(path, None));
            assert_eq!(total, 93);
        } else {
            total += verify(command, || authority::selected(path));
            assert_eq!(total, 78);
        }
    }
}

#[test]
fn selection_attachment_writers() {
    use attachments::{answer_for_outcome, PickKind, PickOutcome};
    let command = "attachment_selection_pick";
    let mut total = verify(command, || json!(answer_for_outcome(PickKind::Files, PickOutcome::Cancelled)));
    total += verify(command, || json!(answer_for_outcome(PickKind::Files, PickOutcome::Unavailable)));
    total += verify(command, || json!(attachments::read_selected_files(&[], true)));
    for reason in [attachments::UNAUTHORIZED, attachments::REQUEST_INVALID, attachments::WORKER_FAILED] {
        total += verify(command, || json!(attachments::refused(reason)));
    }
    // Exercise every nested writer without reading files or opening a dialog.
    total += verify(command, || json!(Pick::Selected {
        ok: Flag, canceled: Flag, truncated: false,
        files: (0..attachments::MAX_FILES).map(|i| Attachment::File {
            name: format!("f{i}"), content: "YQ==".into(), size: 1,
        }).collect(),
        skipped: vec![
            Skipped::Measured { name: "g".into(), reason: MeasuredReason(TOO_LARGE), size: attachments::MAX_FILE_BYTES + 1 },
            Skipped::Measured { name: "h".into(), reason: MeasuredReason(TOO_MANY), size: 0 },
            Skipped::Unreadable { name: "i".into(), reason: UnreadableReason(UNREADABLE) },
        ],
    }));
    assert_eq!(total, 201);
}

#[test]
fn export_selection_replies() {
    println!("\nCV_SELECTION_REPLIES {}", export());
}
