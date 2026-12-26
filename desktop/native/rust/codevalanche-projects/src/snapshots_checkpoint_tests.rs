use super::*;

const SLUG: &str = "app/[...slug]/page.tsx";

struct Fixture {
    ctx: ProjectsContext,
    m: Value,
    root: PathBuf,
    _dir: tempfile::TempDir,
}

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
    std::fs::create_dir_all(&ctx.home_dir).unwrap();
    let m = crate::registry::handle(
        &ctx,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Fixture"}),
    )
    .unwrap()["workspace"]
        .clone();
    let root = ctx.root(&m).unwrap();
    std::fs::write(root.join("a.txt"), "before\n").unwrap();
    Fixture {
        ctx,
        m,
        root,
        _dir: dir,
    }
}

impl Fixture {
    fn write(&self, path: &str, content: &str) {
        let path = self.root.join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, content).unwrap();
    }

    fn text(&self, path: &str) -> Option<String> {
        std::fs::read_to_string(self.root.join(path)).ok()
    }

    fn capture(&self) -> Value {
        capture(&self.ctx, &self.m).unwrap()
    }

    /// A checkpoint as versions before the marker wrote it. They skipped every
    /// path containing "..", so capture it before creating such a file.
    fn capture_as_older_version(&self) -> String {
        let bundle = sealed(self.capture(), None);
        let id = bundle["id"].as_str().unwrap().to_owned();
        let path = metadata(&self.ctx, &self.m, &format!("checkpoint-bundles/{id}.json")).unwrap();
        crate::fs::write_json(&path, &bundle).unwrap();
        id
    }

    fn intent(&self) -> PathBuf {
        metadata(&self.ctx, &self.m, "checkpoint-restore/restore-intent.json").unwrap()
    }

    /// What a restore that stopped after its first write leaves behind.
    fn stop_a_restore_of(&self, id: &str) {
        self.leave_intent(json!({
            "version":1, "status":"in-flight", "bundleId":id,
            "rescue":{"bundleId":FIRST_RESCUE},
        }));
    }

    fn leave_intent(&self, intent: Value) {
        let path = self.intent();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        crate::fs::write_json(&path, &intent).unwrap();
    }
}

/// The copy of the person's files that an interrupted restore took.
const FIRST_RESCUE: &str = "cwcb_00000000000000000000000000000001";

/// The bundle with this marker, or without one, and with matching hashes.
fn sealed(mut bundle: Value, path_rule: Option<u64>) -> Value {
    let object = bundle.as_object_mut().unwrap();
    for key in ["id", "bundleSha256", "pathRule"] {
        object.remove(key);
    }
    if let Some(rule) = path_rule {
        bundle["pathRule"] = json!(rule);
    }
    bundle["id"] = json!(format!("cwcb_{}", &hash(&bundle)[..32]));
    bundle["bundleSha256"] = json!(hash(&bundle));
    bundle
}

#[test]
fn an_older_checkpoint_leaves_the_files_it_never_covered() {
    let f = fixture();
    let id = f.capture_as_older_version();
    f.write("a.txt", "after\n");
    f.write("new.txt", "new\n");
    f.write("a..b.txt", "mine\n");
    f.write(SLUG, "page\n");

    let planned = plan(&f.ctx, &f.m, &id).unwrap();
    assert_eq!(planned["notCovered"], json!(["a..b.txt", SLUG]));
    assert_eq!(planned["summary"]["restoreDelete"], 1, "{planned}");
    assert_eq!(planned["summary"]["restoreReplace"], 1, "{planned}");
    assert!(planned["entries"]
        .as_array()
        .unwrap()
        .iter()
        .all(|e| !e["path"].as_str().unwrap().contains("..")));
    let count = |side: &str| planned[side]["fileCount"].as_u64().unwrap();
    assert_eq!(count("current"), count("target") + 1);
    assert_eq!(
        planned["current"]["totalBytes"],
        planned["summary"]["currentBytes"]
    );

    let done = apply(&f.ctx, &f.m, &id, planned["planSha256"].as_str()).unwrap();
    assert_eq!(done["status"], "restored");
    assert_eq!(done["restoredRootSha256"], planned["target"]["rootSha256"]);
    assert_eq!(f.text("a.txt").as_deref(), Some("before\n"));
    assert_eq!(f.text("new.txt"), None);
    assert_eq!(f.text("a..b.txt").as_deref(), Some("mine\n"));
    assert_eq!(f.text(SLUG).as_deref(), Some("page\n"));
    assert!(!f.intent().exists());

    let again = plan(&f.ctx, &f.m, &id).unwrap();
    assert_eq!(again["summary"]["changedEntries"], 0, "{again}");
    assert_eq!(
        again["current"]["rootSha256"],
        again["target"]["rootSha256"]
    );
    assert_eq!(
        again["current"]["totalBytes"],
        again["target"]["totalBytes"]
    );

    // The copy taken before the restore is a new one and covers every name.
    let rescue = done["rescue"]["bundleId"].as_str().unwrap();
    let rescue = plan(&f.ctx, &f.m, rescue).unwrap();
    assert_eq!(rescue["notCovered"], json!([]));
    assert_eq!(rescue["summary"]["restoreAdd"], 1, "{rescue}");
    assert_eq!(rescue["summary"]["restoreReplace"], 1, "{rescue}");
    assert_eq!(rescue["summary"]["restoreDelete"], 0, "{rescue}");
}

#[test]
fn a_new_checkpoint_removes_a_dotted_file_added_later() {
    let f = fixture();
    f.write("kept..txt", "kept\n");
    let bundle = f.capture();
    assert_eq!(bundle["version"], 2, "older versions read only version 2");
    assert_eq!(bundle["pathRule"], 2);
    let id = bundle["id"].as_str().unwrap();
    f.write("a..b.txt", "added later\n");
    f.write("kept..txt", "changed\n");
    let planned = plan(&f.ctx, &f.m, id).unwrap();
    assert_eq!(planned["notCovered"], json!([]));
    assert_eq!(planned["summary"]["restoreDelete"], 1, "{planned}");
    let done = apply(&f.ctx, &f.m, id, planned["planSha256"].as_str()).unwrap();
    assert_eq!(done["status"], "restored");
    assert_eq!(f.text("a..b.txt"), None);
    assert_eq!(f.text("kept..txt").as_deref(), Some("kept\n"));
}

#[test]
fn the_path_rule_marker_is_part_of_the_checkpoint_hash() {
    let f = fixture();
    f.write("a..b.txt", "covered\n");
    let bundle = f.capture();
    let refusal = |bundle: &Value| verify_bundle(bundle, &f.m).unwrap_err().message;

    let mut stripped = bundle.clone();
    stripped.as_object_mut().unwrap().remove("pathRule");
    assert_eq!(refusal(&stripped), "checkpoint_bundle_integrity_manifest");
    assert_eq!(
        refusal(&sealed(bundle.clone(), Some(3))),
        "checkpoint_restore_path_rule_unsupported"
    );
    verify_bundle(&sealed(bundle, Some(2)), &f.m).unwrap();
}

/// 1.1.91 covered these names but wrote no marker.
#[test]
fn a_checkpoint_without_the_marker_that_has_a_dotted_file_covers_them_all() {
    let f = fixture();
    f.write("kept..txt", "kept\n");
    let id = f.capture_as_older_version();
    f.write("kept..txt", "changed\n");
    f.write("a..b.txt", "added later\n");
    let done = apply(&f.ctx, &f.m, &id, None).unwrap();
    assert_eq!(done["status"], "restored");
    assert_eq!(f.text("kept..txt").as_deref(), Some("kept\n"));
    assert_eq!(f.text("a..b.txt"), None);
}

#[test]
fn an_older_checkpoint_finishes_a_restore_that_was_interrupted() {
    let f = fixture();
    let id = f.capture_as_older_version();
    f.write("a..b.txt", "mine\n");
    // Stopped between two writes: `a.txt` is back, `new.txt` is not gone yet.
    f.write("new.txt", "new\n");
    f.stop_a_restore_of(&id);
    let done = apply(&f.ctx, &f.m, &id, None).unwrap();
    assert_eq!(done["status"], "restored");
    // The new copy holds the half restored files; the first one, the person's.
    assert_eq!(done["originalRescue"]["bundleId"], FIRST_RESCUE);
    assert_ne!(done["rescue"]["bundleId"], FIRST_RESCUE);
    assert_eq!(f.text("new.txt"), None);
    assert_eq!(f.text("a..b.txt").as_deref(), Some("mine\n"));
    assert!(!f.intent().exists());

    // Stopped after the last write, before the check.
    f.stop_a_restore_of(&id);
    let done = apply(&f.ctx, &f.m, &id, None).unwrap();
    assert_eq!(done["status"], "already-current");
    assert_eq!(done["originalRescue"]["bundleId"], FIRST_RESCUE);
    assert_eq!(f.text("a..b.txt").as_deref(), Some("mine\n"));
    assert!(!f.intent().exists(), "it would block every other restore");

    // Nothing was interrupted this time.
    let done = apply(&f.ctx, &f.m, &id, None).unwrap();
    assert!(done.get("originalRescue").is_none(), "{done}");
}

#[test]
fn a_restore_interrupted_twice_still_names_the_first_copy() {
    let f = fixture();
    f.write("d", "file\n");
    let id = f.capture_as_older_version();
    // `d` cannot be written back while a folder has its name, so the restore
    // fails after it recorded its intent.
    std::fs::remove_file(f.root.join("d")).unwrap();
    f.write("d/x..y.txt", "mine\n");
    f.stop_a_restore_of(&id);
    apply(&f.ctx, &f.m, &id, None).unwrap_err();
    let intent = crate::fs::read_json(&f.intent()).unwrap();
    assert_eq!(intent["originalRescue"]["bundleId"], FIRST_RESCUE);
    assert_ne!(intent["rescue"]["bundleId"], FIRST_RESCUE);
    assert_eq!(f.text("d/x..y.txt").as_deref(), Some("mine\n"));
}

#[test]
fn a_restore_keeps_the_first_copy_its_intent_already_carries() {
    let f = fixture();
    let id = f.capture_as_older_version();
    f.write("new.txt", "new\n");
    f.leave_intent(json!({
        "version":1, "bundleId":id,
        "rescue":{"bundleId":"cwcb_00000000000000000000000000000002"},
        "originalRescue":{"bundleId":FIRST_RESCUE},
    }));
    let done = apply(&f.ctx, &f.m, &id, None).unwrap();
    assert_eq!(done["status"], "restored");
    assert_eq!(done["originalRescue"]["bundleId"], FIRST_RESCUE);
}

#[test]
fn only_the_intent_of_the_same_checkpoint_is_removed() {
    let f = fixture();
    let ours = "cwcb_00000000000000000000000000000003";
    clear_intent(&f.intent(), ours).unwrap();
    f.leave_intent(json!({"version":1,"bundleId":"cwcb_00000000000000000000000000000004"}));
    clear_intent(&f.intent(), ours).unwrap();
    assert!(f.intent().exists());
    f.leave_intent(json!({"version":1,"bundleId":ours}));
    clear_intent(&f.intent(), ours).unwrap();
    assert!(!f.intent().exists());
}

#[test]
fn an_older_checkpoint_with_a_folder_named_like_dots_restores() {
    let f = fixture();
    let name = "\u{2026}/x.txt";
    f.write(name, "before\n");
    let id = f.capture_as_older_version();
    f.write(name, "after\n");
    f.write("\u{3000}/new.txt", "new\n");
    let done = apply(&f.ctx, &f.m, &id, None).unwrap();
    assert_eq!(done["status"], "restored");
    assert_eq!(f.text(name).as_deref(), Some("before\n"));
    assert_eq!(f.text("\u{3000}/new.txt"), None);
}

#[test]
fn a_file_name_that_reads_as_a_git_range_comes_back() {
    let f = fixture();
    // The object id of "hello\n" starts with ce01362503, and `b` exists, so
    // `<tree>:b..ce01362503` is also a valid range of two objects.
    let name = "b..ce01362503";
    f.write("hello.txt", "hello\n");
    f.write("b", "left\n");
    f.write(name, "mine\n");
    let id = f.capture()["id"].as_str().unwrap().to_owned();
    f.write(name, "changed\n");
    let done = apply(&f.ctx, &f.m, &id, None).unwrap();
    assert_eq!(done["status"], "restored");
    assert_eq!(f.text(name).as_deref(), Some("mine\n"));
}
