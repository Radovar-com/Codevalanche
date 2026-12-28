//! Files added to a message: which types are taken, how many a message may hold, what happens to
//! the place of a removed one, and what the later clean-up leaves on disk.
#[path = "support/profil.rs"]
mod profil;

use base64::{engine::general_purpose::STANDARD, Engine};
use codevalanche_conversations::{
    attachments::{self, MAX_COUNT},
    Context,
};
use serde_json::{json, Value};
use std::{collections::BTreeSet, fs, path::PathBuf};

struct Project {
    _temp: tempfile::TempDir,
    context: Context,
    id: String,
}

impl Project {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let context = profil::context(temp.path(), profil::TENANT, profil::OWNER);
        let created = codevalanche_projects::registry::handle(
            &context.projects,
            "POST",
            None,
            &Default::default(),
            &json!({"name":"Attachments"}),
        )
        .unwrap();
        let id = created["workspace"]["id"].as_str().unwrap().to_owned();
        Self { _temp: temp, context, id }
    }
    fn folder(&self) -> PathBuf {
        self.context.metadata_root(&self.id, "workspace.read").unwrap().join(".creator/chat-attachments")
    }
    fn index(&self) -> Value {
        serde_json::from_slice(&fs::read(self.folder().join("index.json")).unwrap()).unwrap()
    }
    fn add(&self, batch: &str, removed: Option<&[&str]>) -> Result<String, String> {
        let mut body = json!({"batchId":batch,"fileName":"shot.png","mimeType":"image/png","contentBase64":content("image/png")});
        if let Some(ids) = removed {
            body["removedAttachmentIds"] = json!(ids);
        }
        attachments::upload(&self.context, &self.id, &body)
            .map(|saved| saved["id"].as_str().unwrap().to_owned())
            .map_err(|refused| refused.to_string())
    }
    fn fill(&self, batch: &str, count: usize) -> Vec<String> {
        (0..count).map(|_| self.add(batch, Some(&[])).unwrap()).collect()
    }
}

/// The first bytes a file of this type must have.
fn content(mime: &str) -> String {
    STANDARD.encode(match mime {
        "image/png" => &b"\x89PNG\r\n\x1a\n"[..],
        "image/jpeg" => b"\xff\xd8\xff",
        "image/webp" => b"RIFF\0\0\0\0WEBP",
        "application/pdf" => b"%PDF-1.7",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => b"PK\x03\x04",
        _ => b"text",
    })
}
fn full(refused: Result<String, String>) {
    let refused = refused.unwrap_err();
    assert!(refused.contains("at most 12 attachments"), "{refused}");
}

#[test]
fn every_type_the_window_offers_is_taken_under_its_extensions_and_shown_as_picture_or_document() {
    let types: Value =
        serde_json::from_str(include_str!("../../../../../tests/fixtures/contracts/chat-attachment-types.json")).unwrap();
    let project = Project::new();
    for (mime, extensions) in types.as_object().unwrap() {
        let add = |name: String| {
            attachments::upload(
                &project.context,
                &project.id,
                &json!({"batchId":format!("cab_{}", name.replace('.', "_")),"fileName":name,"mimeType":mime,"contentBase64":content(mime)}),
            )
        };
        let picture = ["image/png", "image/jpeg", "image/webp"].contains(&mime.as_str());
        for extension in extensions.as_array().unwrap() {
            let saved = add(format!("file.{}", extension.as_str().unwrap())).unwrap();
            assert_eq!(saved["kind"], if picture { "image" } else { "document" }, "{mime}");
        }
        let refused = add("file.exe".into()).unwrap_err().to_string();
        assert!(refused.contains("does not match the declared type"), "{mime}: {refused}");
    }
}

#[test]
fn a_removed_file_gives_its_place_back_and_the_shown_ones_keep_the_limit() {
    let project = Project::new();
    let ids = project.fill("batch", MAX_COUNT);
    full(project.add("batch", Some(&[])));
    full(project.add("batch", None));
    // Work in another conversation between the removal and its replacement changes nothing.
    project.add("other", Some(&[])).unwrap();
    project.add("batch", Some(&[&ids[0]])).unwrap();
    full(project.add("batch", Some(&[&ids[0]])));
    let kept: Vec<_> = project.index()["attachments"].as_array().unwrap().iter().map(|row| row["id"].clone()).collect();
    assert!(kept.contains(&json!(ids[0])), "the removed file stays: a queued message may still name it");
}

#[test]
fn files_added_at_the_same_moment_all_stay_listed_and_never_pass_the_limit() {
    let project = Project::new();
    let mut listed: BTreeSet<_> = project.fill("batch", MAX_COUNT - 1).into_iter().collect();
    let together = |batches: [&str; 2]| {
        std::thread::scope(|scope| {
            let adding = batches.map(|batch| {
                let context = profil::context(project._temp.path(), profil::TENANT, profil::OWNER);
                let project = &project;
                scope.spawn(move || {
                    let body = json!({"batchId":batch,"fileName":"shot.png","mimeType":"image/png","contentBase64":content("image/png")});
                    attachments::upload(&context, &project.id, &body)
                        .map(|saved| saved["id"].as_str().unwrap().to_owned())
                        .map_err(|refused| refused.to_string())
                })
            });
            adding.map(|added| added.join().unwrap())
        })
    };
    let (added, refused): (Vec<_>, Vec<_>) = together(["batch", "batch"]).into_iter().partition(Result::is_ok);
    assert_eq!((added.len(), refused.len()), (1, 1));
    full(refused.into_iter().next().unwrap());
    listed.extend(added.into_iter().map(Result::unwrap));
    for _ in 0..4 {
        listed.extend(together(["left", "right"]).map(Result::unwrap));
    }
    let rows = project.index();
    let rows = rows["attachments"].as_array().unwrap();
    assert_eq!(rows.len(), MAX_COUNT + 8);
    assert_eq!(rows.iter().map(|row| row["id"].as_str().unwrap().to_owned()).collect::<BTreeSet<_>>(), listed);
}

#[test]
fn a_sent_file_is_described_without_its_contents_and_the_list_is_not_written() {
    let project = Project::new();
    let saved = attachments::upload(
        &project.context,
        &project.id,
        &json!({"batchId":"batch","fileName":"brief.txt","mimeType":"text/plain","contentBase64":content("text/plain")}),
    )
    .unwrap();
    let request = json!({"runId":"run_summary","batchId":"batch","attachmentIds":[saved["id"]]});
    attachments::resolve_for_run(&project.context, &project.id, &request).unwrap();
    let before = fs::read(project.folder().join("index.json")).unwrap();
    let asset = project.index()["attachments"][0]["assetRelativePath"].as_str().unwrap().to_owned();
    fs::remove_file(project.folder().parent().unwrap().parent().unwrap().join(asset)).unwrap();
    assert_eq!(attachments::summaries_for_run(&project.context, &project.id, &request).unwrap(), [saved]);
    assert_eq!(fs::read(project.folder().join("index.json")).unwrap(), before);
}

/// The clean-up as it runs `seconds` from now.
fn clean_up_after(project: &Project, seconds: i64) {
    let mut projects = project.context.projects.clone();
    projects.now = (chrono::Utc::now() + chrono::Duration::seconds(seconds)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let _ = attachments::collect_expired(&Context::new(projects), &project.id);
}

#[test]
fn the_clean_up_takes_only_empty_quiet_batch_folders() {
    let project = Project::new();
    let folder = project.folder();
    for name in ["cab_empty", "cab_full", "notes"] {
        fs::create_dir_all(folder.join(name)).unwrap();
    }
    fs::write(folder.join("cab_full/shot.b64"), "AAAA").unwrap();
    #[cfg(unix)]
    let outside = project._temp.path().join("outside");
    #[cfg(unix)]
    {
        fs::create_dir(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, folder.join("cab_linked")).unwrap();
    }
    clean_up_after(&project, 0);
    assert!(folder.join("cab_empty").exists(), "an upload may have just made it");
    clean_up_after(&project, 120);
    assert!(!folder.join("cab_empty").exists());
    assert!(folder.join("cab_full/shot.b64").exists());
    assert!(folder.join("notes").exists(), "only batch names");
    #[cfg(unix)]
    assert!(folder.join("cab_linked").symlink_metadata().is_ok() && outside.exists(), "a link and its target stay");
}

#[cfg(unix)]
fn link_folder(target: &std::path::Path, link: &std::path::Path) {
    std::os::unix::fs::symlink(target, link).unwrap();
}
#[cfg(windows)]
fn link_folder(target: &std::path::Path, link: &std::path::Path) {
    // `mklink` reads a `/` inside a path as the start of an option.
    let link: std::path::PathBuf = link.components().collect();
    let done = std::process::Command::new("cmd").args(["/c", "mklink", "/J"]).arg(link).arg(target).output().unwrap();
    assert!(done.status.success(), "{}", String::from_utf8_lossy(&done.stderr));
}

#[test]
fn a_linked_attachments_folder_is_left_alone() {
    let project = Project::new();
    let elsewhere = project._temp.path().join("elsewhere");
    fs::create_dir_all(elsewhere.join("cab_empty")).unwrap();
    link_folder(&elsewhere, &project.folder());
    clean_up_after(&project, 120);
    assert!(elsewhere.join("cab_empty").exists());
}
