//! One entry the project may not or cannot read must not hide the others,
//! neither from search nor from the file tree. The `guard_` tests pin what
//! must stay true: a refused file is never read or replaced, a cancelled read
//! ends with 499, and an error of the project folder itself stays an error.
use codevalanche_projects::{
    files::tree, read_scope, search, studio, ProjectsContext, ProjectsResult,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

struct Fixture {
    ctx: ProjectsContext,
    manifest: Value,
    root: PathBuf,
    outside: PathBuf,
    _dir: tempfile::TempDir,
}

/// A project with one ordinary match, next to a folder outside it.
fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let ctx = ProjectsContext {
        storage_root: dir.path().join("projects"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: "2026-10-28T00:00:00.000Z".into(),
        authorization: None,
    };
    let root = ctx.workspace_dir("fixture").unwrap();
    let outside = dir.path().join("outside");
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(root.join("a.txt"), "needle\n").unwrap();
    let manifest = json!({"rootDir":root, "id":"fixture", "name":"Fixture"});
    Fixture {
        ctx,
        manifest,
        root,
        outside,
        _dir: dir,
    }
}

fn find(f: &Fixture) -> ProjectsResult<Value> {
    let query = BTreeMap::from([("query".to_owned(), "needle".to_owned())]);
    search::search(&f.ctx, &f.manifest, &query)
}

fn list(f: &Fixture) -> ProjectsResult<Value> {
    tree::tree(&f.ctx, &f.manifest, None)
}

fn paths(rows: &Value) -> Vec<String> {
    rows.as_array()
        .unwrap()
        .iter()
        .map(|row| row["path"].as_str().unwrap().to_owned())
        .collect()
}

/// The report of a search that must still find the ordinary file.
fn found_anyway(f: &Fixture) -> Value {
    let report = find(f).expect("one awkward entry ended the whole search");
    assert!(
        paths(&report["files"]).contains(&"a.txt".to_owned()),
        "{report}"
    );
    report
}

fn entry<'a>(entries: &'a Value, path: &str) -> &'a Value {
    entries
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["path"] == path)
        .unwrap_or_else(|| panic!("{path} is not in {entries}"))
}

/// A folder is either listed or says that something in it is not shown.
fn assert_not_silently_empty(folder: &Value) {
    assert_eq!(folder["kind"], "directory", "{folder}");
    assert!(
        folder["truncated"] == true || !folder["children"].as_array().unwrap().is_empty(),
        "{folder}"
    );
}

/// Nobody but root can open the entry until this value is dropped.
#[cfg(unix)]
struct Closed(PathBuf);

#[cfg(unix)]
impl Closed {
    /// None when the permission bits do not bind this account, as for root.
    fn new(path: &Path) -> Option<Self> {
        Self::with_mode(path, 0o000, path)
    }

    /// The same for other permission bits, which must refuse `inside`.
    fn with_mode(path: &Path, mode: u32, inside: &Path) -> Option<Self> {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
        let closed = Self(path.to_owned());
        if std::fs::File::open(inside).is_ok() {
            eprintln!("SKIPPED, NOT PROVEN: this account opens entries without permission (root?)");
            return None;
        }
        Some(closed)
    }
}

#[cfg(unix)]
impl Drop for Closed {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(0o755));
    }
}

#[test]
fn search_survives_a_file_with_two_names() {
    let f = fixture();
    // The layout Cargo leaves behind; `target` is only skipped at the root.
    std::fs::create_dir_all(f.root.join("sub/target/deps")).unwrap();
    std::fs::write(f.root.join("sub/target/x.exe"), "needle").unwrap();
    std::fs::hard_link(
        f.root.join("sub/target/x.exe"),
        f.root.join("sub/target/deps/x.exe"),
    )
    .unwrap();
    let report = found_anyway(&f);
    assert_eq!(paths(&report["files"]), ["a.txt"]);
    let skipped = paths(&report["skippedFiles"]);
    for path in ["sub/target/x.exe", "sub/target/deps/x.exe"] {
        assert!(
            skipped.iter().any(|p| p == path),
            "{path} left out in silence: {report}"
        );
    }
}

#[cfg(unix)]
#[test]
fn search_survives_a_file_it_may_not_open() {
    let f = fixture();
    let locked = f.root.join("locked.txt");
    std::fs::write(&locked, "needle").unwrap();
    let Some(_closed) = Closed::new(&locked) else {
        return;
    };
    let report = found_anyway(&f);
    assert!(
        paths(&report["skippedFiles"]).contains(&"locked.txt".to_owned()),
        "{report}"
    );
}

#[cfg(windows)]
#[test]
fn search_survives_a_file_another_program_holds() {
    use std::os::windows::fs::OpenOptionsExt;
    let f = fixture();
    let held = f.root.join("held.txt");
    std::fs::write(&held, "needle").unwrap();
    let _handle = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&held)
        .unwrap();
    let report = found_anyway(&f);
    assert!(
        paths(&report["skippedFiles"]).contains(&"held.txt".to_owned()),
        "{report}"
    );
}

#[cfg(unix)]
#[test]
fn search_survives_a_folder_it_may_not_open_and_names_it() {
    let f = fixture();
    let folder = f.root.join("closed");
    std::fs::create_dir(&folder).unwrap();
    std::fs::write(folder.join("in.txt"), "needle").unwrap();
    let Some(_closed) = Closed::new(&folder) else {
        return;
    };
    let report = found_anyway(&f);
    assert!(
        paths(&report["skippedFiles"])
            .iter()
            .any(|p| p.trim_end_matches('/') == "closed"),
        "the unread folder is left out in silence: {report}"
    );
}

#[cfg(unix)]
#[test]
fn search_names_what_it_can_list_but_not_reach() {
    let f = fixture();
    let folder = f.root.join("half");
    std::fs::create_dir(&folder).unwrap();
    let inside = folder.join("in.txt");
    std::fs::write(&inside, "needle").unwrap();
    let Some(_closed) = Closed::with_mode(&folder, 0o444, &inside) else {
        return;
    };
    let report = found_anyway(&f);
    let skipped = paths(&report["skippedFiles"]);
    let named = skipped
        .iter()
        .filter(|p| p.as_str() == "half/in.txt")
        .count();
    assert_eq!(named, 1, "{report}");
}

// Other systems refuse to create such a name.
#[cfg(target_os = "linux")]
#[test]
fn search_survives_a_name_that_is_not_unicode_and_names_it() {
    use std::os::unix::ffi::OsStrExt;
    let f = fixture();
    let odd = std::ffi::OsStr::from_bytes(b"odd\xff.txt");
    std::fs::write(f.root.join(odd), "needle").unwrap();
    let report = found_anyway(&f);
    assert_eq!(
        report["skippedFiles"],
        json!([{"path":"odd\u{fffd}.txt","reason":"unreadable"}])
    );
}

#[test]
fn search_survives_more_undecodable_files_than_one_report_names() {
    let f = fixture();
    for i in 0..70 {
        std::fs::write(f.root.join(format!("bad{i:02}.txt")), b"needle \xff\n").unwrap();
    }
    let report = found_anyway(&f);
    // The second pass reads them itself, so none is left out.
    assert_eq!(report["fileCount"], 71, "{report}");
    assert_eq!(report["skippedFiles"], json!([]), "{report}");
}

#[test]
fn search_survives_a_path_over_240_characters() {
    let f = fixture();
    let folder = f.root.join("d".repeat(120)).join("e".repeat(115));
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("needle.txt"), "needle").unwrap();
    found_anyway(&f);
}

#[test]
fn search_survives_a_catch_all_route_folder() {
    let f = fixture();
    let folder = f.root.join("app/[...slug]");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("page.tsx"), "needle").unwrap();
    found_anyway(&f);
}

#[test]
fn filtered_search_names_an_unread_folder_only_when_it_holds_a_candidate() {
    let f = fixture();
    let (first, second) = ("d".repeat(120), "e".repeat(121));
    let folder = f.root.join(&first).join(&second);
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("in.txt"), "needle").unwrap();
    let cases = [
        (format!("{first}/**"), vec![format!("{first}/{second}/")]),
        ("docs/**".to_owned(), vec![]),
    ];
    for (include, unread) in cases {
        let query = BTreeMap::from([
            ("query".to_owned(), "needle".to_owned()),
            ("include".to_owned(), include.clone()),
        ]);
        let report = search::search(&f.ctx, &f.manifest, &query).unwrap();
        assert_eq!(
            paths(&report["skippedFiles"]),
            unread,
            "{include}: {report}"
        );
    }
}

#[cfg(unix)]
#[test]
fn search_survives_a_name_windows_does_not_allow() {
    let f = fixture();
    std::fs::write(f.root.join("notes: draft.txt"), "needle").unwrap();
    found_anyway(&f);
}

#[cfg(unix)]
#[test]
fn tree_survives_a_folder_it_may_not_open_and_marks_it() {
    let f = fixture();
    let folder = f.root.join("closed");
    std::fs::create_dir(&folder).unwrap();
    std::fs::write(folder.join("in.txt"), "text").unwrap();
    let Some(_closed) = Closed::new(&folder) else {
        return;
    };
    let tree = list(&f).expect("one closed folder hid the whole tree");
    entry(&tree["entries"], "a.txt");
    assert_eq!(
        entry(&tree["entries"], "closed")["truncated"],
        true,
        "{tree}"
    );
    let details = studio::read_files(&f.ctx, &f.manifest, None).unwrap();
    assert_eq!(details["selectedPath"], "a.txt");
}

#[test]
fn tree_survives_a_catch_all_route_folder() {
    let f = fixture();
    let folder = f.root.join("app/[...slug]");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("page.tsx"), "text").unwrap();
    let tree = list(&f).expect("one folder name hid the whole tree");
    entry(&tree["entries"], "a.txt");
    let app = entry(&tree["entries"], "app");
    assert_not_silently_empty(entry(&app["children"], "app/[...slug]"));
}

#[test]
fn tree_survives_a_folder_path_over_240_characters() {
    let f = fixture();
    let (first, second) = ("d".repeat(120), "e".repeat(121));
    let folder = f.root.join(&first).join(&second);
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("in.txt"), "text").unwrap();
    let tree = list(&f).expect("one long path hid the whole tree");
    entry(&tree["entries"], "a.txt");
    let parent = entry(&tree["entries"], &first);
    assert_not_silently_empty(entry(&parent["children"], &format!("{first}/{second}")));
}

const SECRET: &str = "needle outside-secret\n";

/// `inside.txt` is a second name of a file that lives outside the project.
fn link_outside(f: &Fixture) {
    let secret = f.outside.join("secret.txt");
    std::fs::write(&secret, SECRET).unwrap();
    std::fs::hard_link(&secret, f.root.join("inside.txt")).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&secret, f.root.join("pointer.txt")).unwrap();
}

#[test]
fn guard_search_never_shows_what_a_linked_file_holds() {
    let f = fixture();
    link_outside(&f);
    let outcome = find(&f);
    assert!(
        !format!("{outcome:?}").contains("outside-secret"),
        "{outcome:?}"
    );
    if let Ok(report) = outcome {
        assert_eq!(paths(&report["files"]), ["a.txt"]);
    }
}

#[test]
fn guard_replace_never_writes_through_a_linked_file() {
    let f = fixture();
    link_outside(&f);
    let mut body = json!({
        "query":"needle", "replacement":"changed",
        "selections":[{
            "path":"inside.txt", "byteStart":0, "byteEnd":6, "matchText":"needle",
            "preimageSha256":tree::hash(SECRET.as_bytes()),
        }],
    });
    let plan = search::plan(&f.ctx, &f.manifest, &body).unwrap();
    assert_eq!(plan["fileCount"], 0, "{plan}");
    assert_eq!(plan["refusals"][0]["path"], "inside.txt", "{plan}");
    assert!(!plan.to_string().contains("outside-secret"), "{plan}");
    body["expectedPlanSha256"] = plan["planSha256"].clone();
    let refused = search::apply(&f.ctx, &f.manifest, &body).unwrap_err();
    assert_eq!(
        (refused.status, refused.code.as_str()),
        (409, "selection_refused")
    );
    for path in [f.outside.join("secret.txt"), f.root.join("inside.txt")] {
        assert_eq!(std::fs::read_to_string(path).unwrap(), SECRET);
    }
}

/// Give a file of the project a second name outside it, which refuses it.
fn write_linked(f: &Fixture, name: &str) {
    std::fs::write(f.root.join(name), SECRET).unwrap();
    std::fs::hard_link(f.root.join(name), f.outside.join(name)).unwrap();
}

#[test]
fn files_panel_opens_when_the_file_it_starts_with_is_refused() {
    // README.md is preferred, and 0.txt is the first one in the tree.
    for refused in ["README.md", "0.txt"] {
        let f = fixture();
        write_linked(&f, refused);
        let details = studio::read_files(&f.ctx, &f.manifest, None).unwrap();
        entry(&details["tree"], refused);
        assert_eq!(details["selectedPath"], "a.txt", "{refused}");
        assert_eq!(details["selectedFileContent"], "needle\n", "{refused}");
        assert!(!details.to_string().contains("outside-secret"), "{details}");
    }
}

#[test]
fn files_panel_opens_with_no_file_when_none_can_be_read() {
    let f = fixture();
    std::fs::remove_file(f.root.join("a.txt")).unwrap();
    write_linked(&f, "README.md");
    write_linked(&f, "z.txt");
    let details = studio::read_files(&f.ctx, &f.manifest, None).unwrap();
    assert_eq!(paths(&details["tree"]), ["README.md", "z.txt"]);
    for key in [
        "selectedPath",
        "selectedFileContent",
        "selectedFileUnsupported",
    ] {
        assert!(details[key].is_null(), "{key}: {details}");
    }
}

/// The panel has no state for "this file is there but may not be read", and
/// each state it has would say something false, so this stays an error.
#[test]
fn guard_a_requested_refused_file_is_an_error_without_its_text() {
    let f = fixture();
    write_linked(&f, "linked.txt");
    let error = studio::read_files(&f.ctx, &f.manifest, Some("linked.txt")).unwrap_err();
    assert_eq!((error.status, error.code.as_str()), (400, "path_invalid"));
    assert!(
        !format!("{error:?}").contains("outside-secret"),
        "{error:?}"
    );
    let details = studio::read_files(&f.ctx, &f.manifest, Some("a.txt")).unwrap();
    assert_eq!(details["selectedPath"], "a.txt");
}

fn count_files(entries: &Value) -> usize {
    entries
        .as_array()
        .unwrap()
        .iter()
        .map(|e| {
            if e["kind"] == "file" {
                1
            } else {
                count_files(&e["children"])
            }
        })
        .sum()
}

/// Cancel at several moments. Whatever the moment, the answer is the whole
/// one or 499, never a part of the project presented as all of it.
fn whole_or_cancelled(route: &str, read: impl Fn() -> ProjectsResult<usize>, whole: usize) {
    let mut cancelled = 0;
    for turns in [0, 8, 64, 512, 4_096, 16_384, 65_536, 262_144] {
        let gone = Arc::new(AtomicBool::new(false));
        let flag = gone.clone();
        let timer = std::thread::spawn(move || {
            (0..turns).for_each(|_| std::thread::yield_now());
            flag.store(true, Ordering::Release);
        });
        let outcome = read_scope::serve("GET", route, gone, &read);
        timer.join().unwrap();
        match outcome {
            Ok(count) => assert_eq!(count, whole, "a cancelled read answered with a part"),
            Err(error) => {
                assert_eq!(error.status, 499, "{error:?}");
                cancelled += 1;
            }
        }
    }
    assert!(cancelled > 0, "no read was cancelled while it ran");
}

#[test]
fn guard_a_cancelled_read_is_never_a_short_answer() {
    let f = fixture();
    for d in 0..40 {
        let folder = f.root.join(format!("d{d:02}"));
        std::fs::create_dir(&folder).unwrap();
        for i in 0..20 {
            std::fs::write(folder.join(format!("f{i:02}.txt")), "needle").unwrap();
        }
    }
    whole_or_cancelled(
        "/api/codevalanche/workspaces/[workspaceId]/search-replace",
        || find(&f).map(|report| report["scannedFileCount"].as_u64().unwrap() as usize),
        801,
    );
    whole_or_cancelled(
        "/api/codevalanche/workspaces/[workspaceId]/files",
        || list(&f).map(|tree| count_files(&tree["entries"])),
        801,
    );
}

fn assert_root_error(f: &Fixture, root: &Path) {
    // ProjectTextFile has no Debug, so these two cannot use unwrap_err.
    assert!(search::inventory_entries(root, None).is_err());
    assert!(search::tool_inventory(root).is_err());
    let manifest = json!({"rootDir":root, "id":"fixture"});
    let query = BTreeMap::from([("query".to_owned(), "needle".to_owned())]);
    search::search(&f.ctx, &manifest, &query).unwrap_err();
    tree::tree(&f.ctx, &manifest, None).unwrap_err();
}

#[test]
fn guard_a_missing_project_folder_is_still_an_error() {
    let f = fixture();
    assert_root_error(&f, &f.root.join("missing"));
    assert_root_error(&f, &f.root.join("a.txt"));
}

#[cfg(unix)]
#[test]
fn guard_an_unreadable_project_folder_is_still_an_error() {
    let f = fixture();
    let Some(_closed) = Closed::new(&f.root) else {
        return;
    };
    assert_root_error(&f, &f.root);
}
