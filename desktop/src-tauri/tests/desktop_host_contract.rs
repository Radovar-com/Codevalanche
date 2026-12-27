use std::collections::BTreeMap;
use std::fs;

use codevalanche_desktop_shell::contract::{
    admit_no_path, authorize_main_studio_caller, normalize_external_url, prepare_reveal_workspace,
    installed_workspace_editors, prepare_workspace_editor_open, DesktopHostError, MenuKeymapBinding, MenuKeymapChord,
    MenuKeymapCondition, MenuKeymapStore,
};
use tempfile::tempdir;

#[test]
fn caller_authority_requires_the_exact_main_label_and_bound_loopback_origin() {
    let allowed = "http://127.42.43.44:43121";

    assert_eq!(
        authorize_main_studio_caller("main-studio", "http://127.42.43.44:43121/studio", allowed),
        Ok(())
    );
    assert_eq!(
        authorize_main_studio_caller("user-browser", "http://127.42.43.44:43121/studio", allowed),
        Err(DesktopHostError::UnauthorizedSender)
    );
    assert_eq!(
        authorize_main_studio_caller("main-studio", "http://127.42.43.44:43122/studio", allowed),
        Err(DesktopHostError::UnauthorizedSender)
    );
    assert_eq!(
        authorize_main_studio_caller("main-studio", "http://128.42.43.44:43121/studio", allowed),
        Err(DesktopHostError::UnauthorizedSender)
    );
}

#[test]
fn open_external_accepts_only_credential_free_http_urls() {
    assert_eq!(
        normalize_external_url(" https://example.com/a b ").unwrap(),
        "https://example.com/a%20b"
    );
    assert_eq!(
        normalize_external_url("file:///C:/Windows/System32/calc.exe"),
        None
    );
    assert_eq!(
        normalize_external_url("https://user:secret@example.com/"),
        None
    );
}

#[test]
fn workspace_editor_open_canonicalizes_an_existing_path_and_closes_the_editor_vocabulary() {
    let root = tempdir().unwrap();
    let file = root.path().join("hello #1.txt");
    fs::write(&file, "hello").unwrap();

    let prepared =
        prepare_workspace_editor_open(file.to_str().unwrap(), "vscode", &admit_everything)
            .unwrap();
    assert_eq!(prepared.canonical_path, fs::canonicalize(&file).unwrap());
    assert_eq!(prepared.path, dunce::simplified(&prepared.canonical_path));
    assert!(!prepared.path.to_string_lossy().starts_with(r"\\?\"));
    assert!(prepared.url.starts_with("vscode://file/"));
    assert!(prepared.url.ends_with("hello%20%231.txt"));
    assert_eq!(
        prepare_workspace_editor_open(file.to_str().unwrap(), "powershell", &admit_everything),
        Err(DesktopHostError::WorkspaceEditorRequestInvalid)
    );
}

#[test]
fn f45_windsurf_joins_the_editor_vocabulary_and_not_installed_has_its_own_code() {
    let root = tempdir().unwrap();
    let file = root.path().join("main.rs");
    fs::write(&file, "fn main() {}").unwrap();
    for editor in ["vscode", "cursor", "windsurf"] {
        let prepared =
            prepare_workspace_editor_open(file.to_str().unwrap(), editor, &admit_everything)
                .unwrap();
        assert!(prepared.url.starts_with(&format!("{editor}://file/")));
    }
    assert_eq!(
        DesktopHostError::WorkspaceEditorNotInstalled.to_string(),
        "workspace_editor_not_installed"
    );
}

#[test]
fn reveal_workspace_refuses_missing_paths_and_returns_the_canonical_existing_item() {
    let root = tempdir().unwrap();
    let file = root.path().join("present.txt");
    fs::write(&file, "present").unwrap();

    let revealed = prepare_reveal_workspace(file.to_str().unwrap(), &admit_everything).unwrap();
    assert_eq!(
        revealed,
        dunce::simplified(&fs::canonicalize(&file).unwrap())
    );
    assert!(!revealed.to_string_lossy().starts_with(r"\\?\"));
    assert_eq!(
        prepare_reveal_workspace(
            root.path().join("missing.txt").to_str().unwrap(),
            &admit_everything,
        ),
        Err(DesktopHostError::WorkspaceRevealFailed)
    );
}

#[test]
fn menu_keymap_set_sanitizes_and_round_trips_the_existing_store_shape() {
    let root = tempdir().unwrap();
    let store = MenuKeymapStore::new(root.path());
    let mut overrides = BTreeMap::new();
    overrides.insert(
        "menu-open-folder".to_owned(),
        Some(MenuKeymapChord {
            modifiers: vec!["mod".into(), "shift".into()],
            key: "o".into(),
        }),
    );
    overrides.insert(
        "constructor".to_owned(),
        Some(MenuKeymapChord {
            modifiers: vec![],
            key: "X".into(),
        }),
    );
    overrides.insert(
        "A".to_owned(),
        Some(MenuKeymapChord {
            modifiers: vec!["mod".into()],
            key: "A".into(),
        }),
    );
    let mut keymap = BTreeMap::new();
    keymap.insert(
        "menu-open-folder".to_owned(),
        MenuKeymapBinding {
            chord: Some(MenuKeymapChord {
                modifiers: vec!["shift".into(), "mod".into()],
                key: "o".into(),
            }),
            condition: Some(MenuKeymapCondition {
                context: "paletteOpen".into(),
                negated: true,
            }),
        },
    );

    let result = store.set(overrides, keymap);
    assert_eq!(result.count, 1);
    assert_eq!(result.keymap_count, 1);
    assert_eq!(
        result.accelerators.get("menu-open-folder").unwrap(),
        &Some("CmdOrCtrl+Shift+O".to_owned())
    );

    let stored = store.get().unwrap();
    let binding = stored.get("menu-open-folder").unwrap();
    assert_eq!(
        binding.chord.as_ref().unwrap().modifiers,
        vec!["mod", "shift"]
    );
    assert_eq!(binding.chord.as_ref().unwrap().key, "O");
    assert_eq!(binding.condition.as_ref().unwrap().context, "paletteOpen");

    let cleared = store.set(BTreeMap::new(), BTreeMap::new());
    assert_eq!(cleared.count, 0);
    assert_eq!(cleared.keymap_count, 0);
    assert!(store.get().unwrap().is_empty());
}

#[test]
fn menu_keymap_explicit_null_survives_publish_hydrate_and_restart() {
    let root = tempdir().unwrap();
    let store = MenuKeymapStore::new(root.path());
    let mut overrides = BTreeMap::new();
    overrides.insert("menu-find".to_owned(), None);
    let mut keymap = BTreeMap::new();
    keymap.insert(
        "menu-find".to_owned(),
        MenuKeymapBinding {
            chord: None,
            condition: None,
        },
    );

    let result = store.set(overrides, keymap);
    assert!(result.ok);
    assert_eq!(result.accelerators.get("menu-find"), Some(&None));
    assert_eq!(store.get().unwrap().get("menu-find").unwrap().chord, None);

    let restarted = MenuKeymapStore::new(root.path());
    assert_eq!(restarted.accelerators().get("menu-find"), Some(&None));
    assert_eq!(
        restarted.get().unwrap().get("menu-find").unwrap().chord,
        None
    );
}

#[test]
fn menu_keymap_binding_requires_the_chord_field_even_when_it_is_null() {
    assert!(
        serde_json::from_value::<MenuKeymapBinding>(serde_json::json!({
            "chord": null,
            "condition": null
        }))
        .is_ok()
    );
    assert!(
        serde_json::from_value::<MenuKeymapBinding>(serde_json::json!({
            "condition": null
        }))
        .is_err()
    );
}

#[test]
fn menu_keymap_set_reports_a_typed_persistence_failure() {
    let root = tempdir().unwrap();
    let occupied = root.path().join("occupied");
    fs::write(&occupied, "not a directory").unwrap();
    let store = MenuKeymapStore::new(&occupied);

    let result = store.set(BTreeMap::new(), BTreeMap::new());
    assert!(!result.ok);
    assert!(!result.persisted);
    assert_eq!(result.count, 0);
    assert_eq!(result.keymap_count, 0);
}

/// These two functions decide the SHAPE of the request (an existing path, a
/// known editor); containment is the caller's predicate and is tested on its
/// own below.
fn admit_everything(_path: &std::path::Path) -> bool {
    true
}

/// THE DEFECT, CLOSED (`AUDIT-API-SURFACE-20260902` §4, MEDIUM).
///
/// Both of these used to accept any absolute path that existed and hand it to
/// `ShellExecuteW` / `explorer.exe /select`. Absolute-and-exists is not
/// containment, it is every file on the machine.
#[test]
fn a_path_outside_the_admitted_set_is_refused_before_the_os_is_asked() {
    let root = tempdir().unwrap();
    let inside = root.path().join("workspace");
    fs::create_dir_all(&inside).unwrap();
    let file = inside.join("present.txt");
    fs::write(&file, "present").unwrap();
    let outside = root.path().join("outside.txt");
    fs::write(&outside, "outside").unwrap();

    let admitted_root = dunce::canonicalize(&inside).unwrap();
    let contained = move |candidate: &std::path::Path| candidate.starts_with(&admitted_root);

    // Inside: both still work, so the refusal below is about containment and
    // not about the path being unusable.
    assert!(prepare_workspace_editor_open(file.to_str().unwrap(), "vscode", &contained).is_ok());
    assert!(prepare_reveal_workspace(file.to_str().unwrap(), &contained).is_ok());

    // Outside: refused, with the path-invalid code rather than a generic
    // failure, so a caller can tell "not allowed" from "could not open".
    assert_eq!(
        prepare_workspace_editor_open(outside.to_str().unwrap(), "vscode", &contained),
        Err(DesktopHostError::WorkspaceEditorPathInvalid)
    );
    assert_eq!(
        prepare_reveal_workspace(outside.to_str().unwrap(), &contained),
        Err(DesktopHostError::WorkspaceRevealPathInvalid)
    );

    // And a traversal out of the admitted tree is measured where it LANDS: the
    // check runs after canonicalization, so `workspace/../outside.txt` is the
    // same refusal as naming the file directly.
    let traversal = inside.join("..").join("outside.txt");
    assert_eq!(
        prepare_reveal_workspace(traversal.to_str().unwrap(), &contained),
        Err(DesktopHostError::WorkspaceRevealPathInvalid)
    );
}

/// The default for a caller with no containment to apply admits nothing.
#[test]
fn the_empty_admission_opens_nothing_at_all() {
    let root = tempdir().unwrap();
    let file = root.path().join("present.txt");
    fs::write(&file, "present").unwrap();
    assert_eq!(
        prepare_reveal_workspace(file.to_str().unwrap(), &admit_no_path),
        Err(DesktopHostError::WorkspaceRevealPathInvalid)
    );
    assert_eq!(
        prepare_workspace_editor_open(file.to_str().unwrap(), "cursor", &admit_no_path),
        Err(DesktopHostError::WorkspaceEditorPathInvalid)
    );
}

/// f45: the page is offered only the editors whose link handler is registered,
/// in the shell's fixed order.
#[test]
fn installed_workspace_editors_keeps_only_registered_schemes_in_order() {
    assert_eq!(installed_workspace_editors(&|_| true), vec!["vscode", "cursor", "windsurf"]);
    assert_eq!(installed_workspace_editors(&|scheme| scheme != "vscode"), vec!["cursor", "windsurf"]);
    assert!(installed_workspace_editors(&|_| false).is_empty());
}

#[test]
fn s6_one_shortcut_this_build_cannot_read_no_longer_empties_the_others() {
    let root = tempdir().unwrap();
    let file = root.path().join("appearance").join("menu-keymap.json");
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    let prior = serde_json::json!({
        "accelerators": {"menu-open-folder": "CmdOrCtrl+Shift+O", "menu-later": {"newer": true}},
        "keymap": {
            "menu-open-folder": {"chord": {"modifiers": ["mod", "shift"], "key": "O"}, "condition": null},
            "menu-later": {"chord": {"modifiers": ["mod"], "key": "L"}, "condition": {"context": "paletteOpen"}}
        }
    })
    .to_string();
    fs::write(&file, &prior).unwrap();
    let store = MenuKeymapStore::new(root.path());
    assert!(
        store.get().unwrap().contains_key("menu-open-folder"),
        "one shortcut this build cannot read emptied every custom shortcut"
    );
    assert_eq!(
        store.accelerators().get("menu-open-folder"),
        Some(&Some("CmdOrCtrl+Shift+O".to_owned()))
    );

    assert!(store.set(BTreeMap::new(), store.get().unwrap()).ok);
    let aside: Vec<_> = fs::read_dir(file.parent().unwrap())
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().starts_with("menu-keymap.json.corrupt-"))
        .collect();
    assert_eq!(aside.len(), 1, "the shortcut this build could not read was written over");
    assert_eq!(fs::read_to_string(aside[0].path()).unwrap(), prior);

    // A file this build reads whole is saved in place, nothing set aside.
    assert!(store.set(BTreeMap::new(), store.get().unwrap()).ok);
    assert_eq!(
        fs::read_dir(file.parent().unwrap()).unwrap().filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".corrupt-")).count(),
        1
    );
}
