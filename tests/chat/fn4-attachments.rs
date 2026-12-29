use codevalanche_conversations::{attachments, Context};
use codevalanche_projects::{registry, ProjectsContext};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
};

const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lcB6WQAAAABJRU5ErkJggg==";
fn fixture() -> (tempfile::TempDir, Context, String) {
    let parent = PathBuf::from(
        std::env::var_os("FN4_TEST_ROOT")
            .expect("set FN4_TEST_ROOT to generated .fn4-tools profiles"),
    );
    assert!(parent.is_absolute(), "FN4_TEST_ROOT must be absolute");
    fs::create_dir_all(&parent).unwrap();
    let temp = tempfile::tempdir_in(parent).unwrap();
    let seq = AtomicU64::new(1);
    let ctx = Context {
        projects: ProjectsContext {
            storage_root: temp.path().join("projects"),
            profile_dir: temp.path().join("profile"),
            home_dir: temp.path().join("home"),
            tenant_id: "local-dev".into(),
            owner_id: "fn4-owner".into(),
            now: "2026-10-29T01:00:00.000Z".into(),
            authorization: None,
        },
        ids: Arc::new(move || {
            format!(
                "00000000-0000-4000-8000-{:012}",
                seq.fetch_add(1, Ordering::SeqCst)
            )
        }),
    };
    let result = registry::handle(
        &ctx.projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"FN4 generated fixture"}),
    )
    .unwrap();
    let wid = result["workspace"]["id"].as_str().unwrap().to_owned();
    (temp, ctx, wid)
}
fn request() -> Value {
    json!({"batchId":"cab_fn4","fileName":"folder/Pixel.PNG","mimeType":" IMAGE/PNG ; charset=binary","contentBase64":format!("data:image/png;base64,{PNG}")})
}
#[test]
fn generated_images_are_addressed_by_hash_alone() {
    let (temp, ctx, wid) = fixture();
    let root = temp.path().join("userdata/generated-images");
    let kept = attachments::store_generated(&root, PNG).unwrap();
    let id = kept["id"].as_str().unwrap();
    assert_eq!(
        attachments::read_generated(&ctx, &wid, id, &root, None)
            .unwrap()
            .headers["Content-Type"],
        "image/png"
    );
    let second = registry::handle(
        &ctx.projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Other generated fixture"}),
    )
    .unwrap()["workspace"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    attachments::read_generated(&ctx, &second, id, &root, None).unwrap();
    let legacy = temp.path().join("legacy");
    fs::create_dir_all(&legacy).unwrap();
    let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, PNG).unwrap();
    fs::write(legacy.join(format!("{id}.png")), &bytes).unwrap();
    attachments::read_generated(&ctx, &wid, id, &legacy, None).unwrap();
    attachments::read_generated(&ctx, &second, id, &legacy, None).unwrap();
    let bad = temp.path().join("bad");
    fs::create_dir_all(&bad).unwrap();
    fs::write(bad.join(format!("{id}.png")), b"not image").unwrap();
    assert!(attachments::read_generated(&ctx, &wid, id, &bad, None).is_err());
    assert!(!bad.join("owners").exists());
}
#[test]
fn produced_long_paths_pdf_bytes_and_protected_paths_are_enforced() {
    let (_temp, ctx, wid) = fixture();
    let root = ctx
        .projects
        .root(&ctx.workspace(&wid, "workspace.read").unwrap())
        .unwrap();
    let relative = format!("{}report.pdf", "long-but-ordinary-directory/".repeat(11));
    assert!(relative.len() > 240);
    let path = root.join(&relative);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let pdf = b"%PDF-1.7\nopaque\0\xff\n%%EOF";
    fs::write(&path, pdf).unwrap();
    let asset = attachments::read_produced(&ctx, &wid, &relative, None).unwrap();
    assert_eq!(asset.bytes, pdf);
    assert_eq!(asset.headers["Cache-Control"], "private, no-store");
    assert_eq!(
        attachments::read_produced(&ctx, &wid, "secrets/plan.json", None)
            .unwrap_err()
            .status,
        403
    );
    assert_eq!(
        attachments::read_produced(&ctx, &wid, ".creator/index.json", None)
            .unwrap_err()
            .status,
        403
    );
    assert_eq!(
        attachments::read_produced(&ctx, &wid, "../report.pdf", None)
            .unwrap_err()
            .status,
        400
    );
    assert_eq!(
        attachments::read_produced(&ctx, &wid, "missing.pdf", None)
            .unwrap_err()
            .status,
        404
    );
}
/// What an agent wrote is shown under its own type; what leaves the project,
/// is not a plain file, has no preview or is too large is not.
#[test]
fn only_a_plain_previewable_file_of_the_project_is_shown() {
    let (_temp, ctx, wid) = fixture();
    let root = ctx.projects.root(&ctx.workspace(&wid, "workspace.read").unwrap()).unwrap();
    fs::create_dir_all(root.join("reports")).unwrap();
    fs::write(root.join("reports/summary.md"), "# produced\n").unwrap();
    fs::write(root.join("reports/my chart.PNG"), b"\x89PNG").unwrap();
    fs::write(root.join("src.ts"), "export {}\n").unwrap();
    // A sparse file: one byte over what one answer may carry.
    fs::File::create(root.join("reports/huge.pdf")).unwrap().set_len(16 * 1024 * 1024 + 1).unwrap();
    let status = |path: &str| attachments::read_produced(&ctx, &wid, path, None).err().map_or(200, |error| error.status);
    for hostile in ["../outside.png", "..\\outside.png", "reports/../../outside.png", "C:\\Windows\\hosts.png", "/etc/passwd.png", "./relative.png", "   "] {
        assert_eq!(status(hostile), 400, "{hostile}");
    }
    assert_eq!(status("reports/my chart.PNG"), 200);
    assert_eq!(status("src.ts"), 415);
    assert_eq!(status("reports/huge.pdf"), 413);
    let long = format!("{}{}.pdf", "deeply_nested_module/".repeat(7), "r".repeat(246));
    fs::create_dir_all(root.join(&long).parent().unwrap()).unwrap();
    fs::write(root.join(&long), b"%PDF-1.7").unwrap();
    assert_eq!(status("reports/summary.md"), 200);
    assert_eq!(status(&long), 200);
    assert_eq!(status("reports/missing.pdf"), 404);
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(root.join("reports/summary.md"), root.join("reports/link.md")).unwrap();
        assert_eq!(status("reports/link.md"), 400);
    }
}
#[cfg(windows)]
#[test]
fn produced_intermediate_junction_is_refused() {
    let (temp, ctx, wid) = fixture();
    let root = ctx
        .projects
        .root(&ctx.workspace(&wid, "workspace.read").unwrap())
        .unwrap();
    let outside = temp.path().join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("report.pdf"), b"%PDF-1.7").unwrap();
    let junction = root.join("escape");
    // Spelled in full: this is the file's only process, and only on Windows.
    let output = std::process::Command::new("cmd")
        .args(["/c", "mklink", "/J"])
        .arg(&junction)
        .arg(&outside)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        attachments::read_produced(&ctx, &wid, "escape/report.pdf", None)
            .unwrap_err()
            .status,
        400
    );
    fs::remove_dir(junction).unwrap();
}
#[test]
fn a_produced_picture_is_read_from_the_copy_of_the_thread_that_shows_it() {
    let (_temp, ctx, wid) = fixture();
    let manifest = ctx.workspace(&wid, "workspace.read").unwrap();
    let copy = codevalanche_projects::git::owned_worktree_path(&ctx.projects, &manifest, "conv-a");
    fs::create_dir_all(&copy).unwrap();
    fs::write(copy.join(".git"), "gitdir: fixture").unwrap();
    fs::write(copy.join("shot.png"), b"copy").unwrap();
    fs::write(ctx.projects.root(&manifest).unwrap().join("shot.png"), b"project").unwrap();
    let read = |conversation| attachments::read_produced_range(&ctx, &wid, "shot.png", conversation, None, None).unwrap().1.bytes;
    assert_eq!(read(Some("conv-a")), b"copy");
    assert_eq!(read(Some("conv-b")), b"project");
    assert_eq!(read(None), b"project");
    assert!(attachments::read_produced_range(&ctx, &wid, "../shot.png", Some("conv-a"), None, None).is_err());
}
#[test]
fn expiry_retains_holds_consumed_rows_and_unknown_queue_references() {
    let (_temp, mut ctx, wid) = fixture();
    let a = attachments::upload(&ctx, &wid, &request()).unwrap();
    let b = attachments::upload(&ctx, &wid, &request()).unwrap();
    let c = attachments::upload(&ctx, &wid, &request()).unwrap();
    let root = ctx.creator_root(&wid, "workspace.edit").unwrap();
    let index = root.join("chat-attachments/index.json");
    let mut doc: Value = serde_json::from_slice(&fs::read(&index).unwrap()).unwrap();
    doc["attachments"][0]["consumedAt"] = json!("2026-10-29T02:00:00.000Z");
    doc["attachments"][1]["acceptedSnapshotHold"] =
        json!({"digest":"a".repeat(64),"runId":"run_hold"});
    fs::write(&index, serde_json::to_vec(&doc).unwrap()).unwrap();
    fs::create_dir_all(root.join("prompt-queues")).unwrap();
    fs::write(root.join("prompt-queues/draft-new.json"), b"corrupt").unwrap();
    ctx.projects.now = "2026-11-01T01:00:00.000Z".into();
    assert_eq!(
        attachments::collect_expired(&ctx, &wid).unwrap()["deletedCount"],
        0
    );
    fs::write(
        root.join("prompt-queues/draft-new.json"),
        serde_json::to_vec(&json!({"rows":[{"payload":{"attachments":[{"id":c["id"]}]}}]}))
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        attachments::collect_expired(&ctx, &wid).unwrap()["deletedCount"],
        0
    );
    fs::write(root.join("prompt-queues/draft-new.json"), b"{\"rows\":[]}").unwrap();
    assert_eq!(
        attachments::collect_expired(&ctx, &wid).unwrap()["deletedCount"],
        1
    );
    assert!(attachments::read(&ctx, &wid, a["id"].as_str().unwrap(), None).is_ok());
    assert!(attachments::read(&ctx, &wid, b["id"].as_str().unwrap(), None).is_ok());
    assert!(attachments::read(&ctx, &wid, c["id"].as_str().unwrap(), None).is_err());
}
#[test]
fn native_attachment_material_is_verified_before_consumption_and_hold_publication() {
    let (_temp, ctx, wid) = fixture();
    let attachment = attachments::upload(&ctx, &wid, &request()).unwrap();
    let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, PNG).unwrap();
    use sha2::{Digest, Sha256};
    let mut expected = attachment.clone();
    expected["sha256"] = json!(format!("{:x}", Sha256::digest(&bytes)));
    let body = json!({"runId":"run-accepted","batchId":"cab_fn4","attachmentIds":[attachment["id"]],"expectedAttachments":[expected],"consume":false,"retainForAcceptedSnapshot":"a".repeat(64)});
    assert_eq!(
        attachments::resolve_for_run(&ctx, &wid, &body).unwrap()[0].bytes,
        bytes
    );
    let index_path = ctx
        .creator_root(&wid, "workspace.read")
        .unwrap()
        .join("chat-attachments/index.json");
    let held: Value = serde_json::from_slice(&fs::read(&index_path).unwrap()).unwrap();
    assert_eq!(
        held["attachments"][0]["acceptedSnapshotHold"]["runId"],
        "run-accepted"
    );
    assert!(held["attachments"][0]["consumedAt"].is_null());
    let mut changed = body.clone();
    changed["expectedAttachments"][0]["sha256"] = json!("b".repeat(64));
    changed["consume"] = json!(true);
    assert_eq!(
        attachments::resolve_for_run(&ctx, &wid, &changed)
            .unwrap_err()
            .code,
        "invalid_attachment"
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(&index_path).unwrap()).unwrap(),
        held
    );
    let mut consume = body;
    consume["consume"] = json!(true);
    consume
        .as_object_mut()
        .unwrap()
        .remove("retainForAcceptedSnapshot");
    attachments::resolve_for_run(&ctx, &wid, &consume).unwrap();
    let consumed: Value = serde_json::from_slice(&fs::read(index_path).unwrap()).unwrap();
    assert_eq!(consumed["attachments"][0]["runId"], "run-accepted");
    assert!(!consumed["attachments"][0]["consumedAt"].is_null());
    assert!(consumed["attachments"][0]
        .get("acceptedSnapshotHold")
        .is_none());
}
#[test]
fn attachment_exact_ten_mib_and_batch_twelve_file_cap_match_contract() {
    let (_temp, ctx, wid) = fixture();
    let bytes = vec![b'x'; 10 * 1024 * 1024];
    let encoded = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &bytes);
    let body = json!({"batchId":"cab_limit","fileName":"limit.txt","mimeType":"text/plain","contentBase64":encoded});
    let summary = attachments::upload(&ctx, &wid, &body).unwrap();
    assert_eq!(summary["sizeBytes"], bytes.len());
    let mut too_large = bytes;
    too_large.push(b'x');
    let mut body = body;
    body["contentBase64"] = json!(base64::Engine::encode(
        &base64::engine::general_purpose::STANDARD,
        too_large
    ));
    assert_eq!(
        attachments::upload(&ctx, &wid, &body).unwrap_err().code,
        "invalid_attachment"
    );
    for _ in 0..12 {
        attachments::upload(&ctx, &wid, &request()).unwrap();
    }
    assert_eq!(
        attachments::upload(&ctx, &wid, &request())
            .unwrap_err()
            .message,
        "A chat prompt can include at most 12 attachments."
    );
}
#[test]
fn missing_attachment_read_keeps_the_disk_tree_unchanged() {
    let (_temp, ctx, wid) = fixture();
    let root = ctx.creator_root(&wid, "workspace.read").unwrap();
    assert!(!root.join("chat-attachments").exists());
    assert_eq!(
        attachments::read(&ctx, &wid, "missing", None)
            .unwrap_err()
            .code,
        "attachment_not_found"
    );
    assert!(
        !root.join("chat-attachments").exists(),
        "a GET for a missing file must not create its storage directory"
    );
}
#[test]
fn expiry_removes_only_quiet_empty_batch_directories() {
    let (_temp, mut ctx, wid) = fixture();
    let root = ctx.creator_root(&wid, "workspace.edit").unwrap();
    fs::create_dir_all(root.join("chat-attachments/cab_old")).unwrap();
    fs::create_dir_all(root.join("chat-attachments/ordinary")).unwrap();
    fs::create_dir_all(root.join("chat-attachments/cab_nonempty")).unwrap();
    fs::write(root.join("chat-attachments/cab_nonempty/keep"), "keep").unwrap();
    ctx.projects.now = "2099-10-29T01:00:00.000Z".into();
    attachments::collect_expired(&ctx, &wid).unwrap();
    assert!(!root.join("chat-attachments/cab_old").exists());
    assert!(root.join("chat-attachments/ordinary").is_dir());
    assert!(root.join("chat-attachments/cab_nonempty/keep").is_file());
}
