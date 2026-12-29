//! The files a run receives: exact bytes, inside its own folder, or a refusal.
use super::*;

const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lcB6WQAAAABJRU5ErkJggg==";

impl Fixture {
    fn index(&self) -> PathBuf {
        self.storage.join(".creator/chat-attachments/index.json")
    }
    fn native(&self) -> PathBuf {
        self.storage.join(".creator/chat-attachments/native")
    }
    fn edit(&self, id: &str, change: impl FnOnce(&mut Value)) {
        let mut index: Value = serde_json::from_slice(&std::fs::read(self.index()).unwrap()).unwrap();
        change(index["attachments"].as_array_mut().unwrap().iter_mut().find(|row| row["id"] == id).unwrap());
        std::fs::write(self.index(), index.to_string()).unwrap();
    }
    fn asset(&self, id: &str) -> PathBuf {
        self.storage.join(format!(".creator/chat-attachments/batch/{id}.base64"))
    }
    fn hold(&self, id: &str, name: &str, bytes: &[u8]) {
        std::fs::write(self.asset(id), base64::engine::general_purpose::STANDARD.encode(bytes)).unwrap();
        self.edit(id, |row| {
            row["fileName"] = json!(name);
            row["sizeBytes"] = json!(bytes.len());
        });
    }
    fn ask(&self, batch: &str, ids: &[&str]) -> Result<Vec<codevalanche_agent_runtime::runtime::native_plans::NativeAttachment>, String> {
        let input = json!({"prompt":"Read the files","attachmentBatchId":batch,"attachmentIds":ids});
        let mut request = self.request.clone();
        request.input = input;
        AcceptedMaterialProducer::new(Arc::new(Images(ImageSupport::Supported)))
            .prepare(&self.ctx, &self.scope, &self.model, &request, self.store.clone(), Arc::new(Clock), self.conversation.clone())
            .and_then(|prepared| {
                let identity = normalize_identity(&request.input)?;
                prepared.unwrap().materialize(&request.run_id, &self.root, &identity.batch_id, &identity.ids)
            })
            .map_err(|error| error.code.to_string())
    }
    /// One later run asks for the accepted bytes of `ids`, which must be this row.
    fn later(&self, run: &str, batch: &str, ids: &[String]) -> Result<Vec<codevalanche_agent_runtime::runtime::native_plans::NativeAttachment>, String> {
        let index: Value = serde_json::from_slice(&std::fs::read(self.index()).unwrap()).unwrap();
        let expected = index["attachments"].as_array().unwrap().iter()
            .filter(|row| ids.iter().any(|id| row["id"] == *id))
            .map(|row| {
                let id = row["id"].as_str().unwrap();
                let bytes = base64::engine::general_purpose::STANDARD.decode(std::fs::read(self.asset(id)).unwrap_or_default()).unwrap();
                let mut reference = row.clone();
                use sha2::Digest;
                reference["sha256"] = json!(format!("{:x}", sha2::Sha256::digest(bytes)));
                reference
            })
            .collect::<Vec<_>>();
        materialize_accepted(&self.ctx.projects, Clock.unix_ms(), &self.storage, &self.root, &self.scope.workspace_id, batch, run, ids, &expected)
            .map_err(|error| error.code.to_string())
    }
}

#[test]
fn a_run_reads_the_exact_bytes_from_its_own_folder() {
    let f = Fixture::new();
    let long = "Requirement line.\n".repeat(3_000);
    f.hold("document", "requirements.txt", long.as_bytes());
    let files = f.ask("batch", &["image", "document"]).unwrap();
    assert_eq!(files.iter().map(|file| file.kind.as_str()).collect::<Vec<_>>(), ["image", "document"]);
    for (file, bytes) in files.iter().zip([base64::engine::general_purpose::STANDARD.decode(PNG).unwrap(), long.into_bytes()]) {
        assert!(file.workspace_relative_path.starts_with(".creator/chat-attachments/native/run_fixture/"));
        assert!(!file.workspace_relative_path.contains("..") && !file.workspace_relative_path.contains('\\'));
        assert_eq!(std::fs::read(f.root.join(&file.workspace_relative_path)).unwrap(), bytes);
        assert_eq!(std::fs::read(&file.absolute_path).unwrap(), bytes);
    }
}

#[test]
fn a_repeated_file_is_written_once_and_a_retry_gets_its_own_folder() {
    let f = Fixture::new();
    let image = ["image".to_string()];
    let first = f.later("run_first", "batch", &["image".into(), "image".into()]).unwrap();
    assert_eq!(first.len(), 1);
    let again = f.later("run_first", "batch", &image).unwrap();
    assert_eq!(again[0].absolute_path, first[0].absolute_path);
    let retried = f.later("run_retry", "batch", &image).unwrap();
    assert!(retried[0].workspace_relative_path.contains("/run_retry/"));
    assert_eq!(f.later("run_other", "another_batch", &image).err().unwrap(), "attachment_not_found");
}

#[test]
fn an_unknown_foreign_or_missing_file_is_refused_before_anything_is_written() {
    let f = Fixture::new();
    let many = |count: usize| (0..count).map(|n| format!("cwaa_{n}")).collect::<Vec<_>>();
    let before = std::fs::read(f.index()).unwrap();
    let ask = |batch: &str, ids: &[String]| f.later("run_fixture", batch, ids).err().unwrap();
    assert_eq!(ask("batch", &["cwaa_does_not_exist".into()]), "attachment_not_found");
    assert_eq!(ask("some_other", &["image".into()]), "attachment_not_found");
    assert_eq!(ask("batch", &many(13)), "invalid_attachment");
    assert_eq!(ask("batch", &many(12)), "attachment_not_found");
    std::fs::remove_file(f.asset("image")).unwrap();
    assert_eq!(ask("batch", &["image".into()]), "attachment_not_found");
    assert_eq!(f.ask("batch", &["image"]).err().unwrap(), "attachment_not_found");
    assert!(!f.native().exists());
    assert_eq!(std::fs::read(f.index()).unwrap(), before);
}

#[test]
fn a_hostile_name_stays_inside_and_a_hostile_address_is_refused() {
    let f = Fixture::new();
    f.edit("image", |row| row["fileName"] = json!("..\\..\\evil.png"));
    let files = f.ask("batch", &["image"]).unwrap();
    assert_eq!(files[0].workspace_relative_path, ".creator/chat-attachments/native/run_fixture/image-evil.png");
    let f = Fixture::new();
    std::fs::copy(f.asset("image"), f.root.parent().unwrap().join("outside.b64")).unwrap();
    f.edit("image", |row| row["assetRelativePath"] = json!(".creator/../../outside.b64"));
    assert!(f.ask("batch", &["image"]).is_err());
    assert!(!f.native().exists());
}

#[test]
fn a_row_that_lies_about_its_file_is_refused_before_anything_is_written() {
    let png = base64::engine::general_purpose::STANDARD.decode(PNG).unwrap();
    let cases: [(&str, Value, &[u8]); 5] = [
        ("attachment_mime_extension_mismatch", json!({"fileName":"shot.pdf"}), &png),
        ("invalid_attachment", json!({"fileName":"shot.bin","mimeType":"application/octet-stream"}), &png),
        ("invalid_attachment", json!({"sizeBytes":999_999}), &png),
        ("attachment_mime_extension_mismatch", json!({"fileName":"tool.exe","mimeType":"text/plain","kind":"document","sizeBytes":17}), b"MZ binary payload"),
        ("invalid_attachment", json!({"sizeBytes":17}), b"%PDF-1.4\n1 0 obj\n"),
    ];
    for (code, change, bytes) in cases {
        let f = Fixture::new();
        std::fs::write(f.asset("image"), base64::engine::general_purpose::STANDARD.encode(bytes)).unwrap();
        f.edit("image", |row| for (key, value) in change.as_object().unwrap() { row[key] = value.clone() });
        let before = std::fs::read(f.index()).unwrap();
        assert_eq!(f.ask("batch", &["image"]).err().unwrap(), code, "{change}");
        assert!(!f.native().exists(), "{change}");
        assert_eq!(std::fs::read(f.index()).unwrap(), before, "{change}");
    }
}

#[test]
fn source_and_data_files_keep_their_real_extension() {
    for name in ["app.ts", "seed.yaml"] {
        let f = Fixture::new();
        f.hold("document", name, b"export const codevalanche = true\n");
        let files = f.ask("batch", &["document"]).unwrap();
        assert!(files[0].workspace_relative_path.ends_with(&format!("/document-{name}")));
    }
}

#[cfg(unix)]
#[test]
fn a_linked_run_folder_is_refused_and_nothing_is_written_through_it() {
    let f = Fixture::new();
    let outside = f._temporary.path().join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::create_dir_all(f.native()).unwrap();
    std::os::unix::fs::symlink(&outside, f.native().join("run_fixture")).unwrap();
    assert!(f.ask("batch", &["image"]).is_err());
    assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0);
}

#[cfg(unix)]
#[test]
fn a_new_run_clears_only_the_folders_older_than_seven_days() {
    let f = Fixture::new();
    let now = std::time::UNIX_EPOCH + Duration::from_millis(Clock.unix_ms());
    let day = Duration::from_secs(24 * 60 * 60);
    for (run, age) in [("run_old", day * 8), ("run_recent", day * 6), ("run_fixture", day * 30)] {
        let folder = f.native().join(run);
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("stale.txt"), "stale").unwrap();
        std::fs::File::open(&folder).unwrap().set_modified(now - age).unwrap();
    }
    f.ask("batch", &["image"]).unwrap();
    let mut left = std::fs::read_dir(f.native()).unwrap().map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect::<Vec<_>>();
    left.sort();
    assert_eq!(left, ["run_fixture", "run_recent"]);
    assert!(f.native().join("run_fixture/stale.txt").exists());
}

#[test]
fn a_planted_hard_link_cannot_redirect_the_write() {
    let f = Fixture::new_kind("claude-code", true);
    let folder = f.native().join("run_fixture");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::hard_link(f.root.join("keep.txt"), folder.join(format!("image-image.png.tmp-{}", std::process::id()))).unwrap();
    let files = f.ask("batch", &["image"]).unwrap();
    assert_eq!(std::fs::read_to_string(f.root.join("keep.txt")).unwrap(), "unchanged external code");
    assert_eq!(std::fs::read(&files[0].absolute_path).unwrap(), base64::engine::general_purpose::STANDARD.decode(PNG).unwrap());
    std::fs::hard_link(f.root.join("keep.txt"), folder.join("document-report-file.txt")).unwrap();
    assert!(f.ask("batch", &["document"]).is_err());
    assert_eq!(std::fs::read_to_string(f.root.join("keep.txt")).unwrap(), "unchanged external code");
}
