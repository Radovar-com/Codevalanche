use codevalanche_conversations::{
    attachments, conversations,
    messages::{self, AppendAuthority},
    reactions, Context,
};
use codevalanche_projects::{registry, studio, ProjectsContext};
use serde_json::{json, Value};
use std::{fs, path::Path, process::Command};

fn command(action: &str, from: &Path, to: &Path) -> bool {
    let exe = std::env::var_os("PORTABLE_TEST_SHELL")
        .unwrap_or_else(|| env!("CARGO_BIN_EXE_codevalanche-portable").into());
    let result = Command::new(exe)
        .arg(action)
        .arg(from)
        .arg(to)
        .output()
        .unwrap();
    eprintln!(
        "{} {} {}",
        action,
        result.status,
        String::from_utf8_lossy(&result.stdout)
    );
    result.status.success()
}

fn context(root: &Path) -> Context {
    Context::new(ProjectsContext {
        storage_root: root.join(".creator-workspaces"),
        profile_dir: root.into(),
        home_dir: root.join("unused"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-12-11T22:00:00.000Z".into(),
        authorization: None,
    })
}

fn json_file(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

#[test]
fn restored_draft_for_an_erased_conversation_cannot_leave_the_profile() {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("source");
    let archive = tmp.path().join("draft-transfer");
    let ctx = context(&source);
    let project = registry::handle(
        &ctx.projects,
        "POST",
        None,
        &Default::default(),
        &json!({"name":"Draft recovery"}),
    )
    .unwrap();
    let wid = project["workspace"]["id"].as_str().unwrap();
    let conv = conversations::create(&ctx, wid, &json!({"title":"Gone"})).unwrap();
    let cid = conv["id"].as_str().unwrap();
    let manifest = ctx.projects.manifest(wid).unwrap();
    studio::ui::handle(&ctx.projects, &manifest, "PATCH", &json!({
        "conversationId":cid, "composerDraft":{"body":"PRIVATE_DRAFT", "updatedAt":ctx.projects.now}
    })).unwrap();
    let path = ctx
        .creator_root(wid, "workspace.read")
        .unwrap()
        .join("studio-ui-state.json");
    let stale = fs::read(&path).unwrap();
    codevalanche_conversations::archive::erase::erase(&ctx, wid, cid).unwrap();
    fs::write(&path, &stale).unwrap();
    assert!(
        studio::ui::read(&ctx.projects, &manifest).unwrap()["composerDrafts"]
            .get(cid)
            .is_none()
    );
    assert!(
        !command("--profile-export", &source, &archive),
        "deleted draft exported"
    );
    assert!(!archive.exists());
    assert_eq!(fs::read(path).unwrap(), stale);
}

#[test]
fn restored_project_must_not_export_a_permanently_deleted_chat() {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("source");
    let archive = tmp.path().join("transfer");
    let ctx = context(&source);
    let project = registry::handle(
        &ctx.projects,
        "POST",
        None,
        &Default::default(),
        &json!({"name":"Two conversations"}),
    )
    .unwrap();
    let wid = project["workspace"]["id"].as_str().unwrap();
    let title = "PRIVATE_DELETED_EXAMPLE";
    let conv = conversations::create(&ctx, wid, &json!({"title":title})).unwrap();
    let cid = conv["id"].as_str().unwrap();
    let message = serde_json::from_value(json!({
        "id":"one","conversationId":cid,"role":"user","title":"You",
        "body":title,"createdAt":ctx.projects.now
    }))
    .unwrap();
    messages::append(&ctx, wid, cid, &[message], AppendAuthority::Client).unwrap();
    let live = conversations::create(&ctx, wid, &json!({"title":"Unrelated"})).unwrap();
    let creator = ctx.creator_root(wid, "workspace.read").unwrap();
    let old = tmp.path().join("backup");
    fn snapshot(from: &Path, to: &Path) {
        fs::create_dir(to).unwrap();
        for entry in fs::read_dir(from).unwrap() {
            let item = entry.unwrap();
            let target = to.join(item.file_name());
            if item.file_type().unwrap().is_dir() {
                snapshot(&item.path(), &target);
            } else {
                fs::copy(item.path(), target).unwrap();
            }
        }
    }
    snapshot(&creator, &old);
    codevalanche_conversations::archive::erase::erase(&ctx, wid, cid).unwrap();
    use codevalanche_conversations::canonical_turns::{paths, Domains, Identity};
    let turns = |id: &str, domain: Domains| {
        let identity = Identity {
            tenant_id: "local-dev".into(),
            workspace_id: wid.into(),
            conversation_id: id.into(),
        };
        paths(&source.join("context-os"), &identity, domain)
            .unwrap()
            .ledger_file
    };
    for domain in [Domains::Canonical, Domains::Legacy] {
        let file = turns(cid, domain);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, json!({"body":"PRIVATE_TURN_EXAMPLE"}).to_string()).unwrap();
    }
    let keep = turns(live["id"].as_str().unwrap(), Domains::Canonical);
    fs::create_dir_all(keep.parent().unwrap()).unwrap();
    fs::write(&keep, json!({"body":"KEEP_TURN_EXAMPLE"}).to_string()).unwrap();
    // An older version stopped between the two names of a publication; no conversation was opened since.
    let staged = keep.with_file_name("turns.jsonl.4242.migration.tmp");
    fs::hard_link(&keep, &staged).unwrap();
    let other = keep.with_file_name("turns.jsonl.copy");
    fs::hard_link(&keep, &other).unwrap();
    let clean = tmp.path().join("clean");
    assert!(!command("--profile-export", &source, &clean), "a name that no publication made stays refused");
    fs::rename(&staged, tmp.path().join("elsewhere")).unwrap();
    assert!(!command("--profile-export", &source, &clean));
    fs::rename(tmp.path().join("elsewhere"), &staged).unwrap();
    fs::remove_file(&other).unwrap();
    assert!(command("--profile-export", &source, &clean));
    let bytes = fs::read(&clean).unwrap();
    let raw = String::from_utf8_lossy(&bytes);
    assert!(
        !raw.contains("PRIVATE_TURN_EXAMPLE"),
        "deleted turn history exported"
    );
    assert_eq!(raw.matches("KEEP_TURN_EXAMPLE").count(), 1);
    assert!(staged.exists(), "the copy leaves its source as it is");
    assert!(turns(cid, Domains::Legacy).is_file());
    assert!(turns(cid, Domains::Canonical).is_file());
    let dest = tmp.path().join("destination");
    assert!(command("--profile-import", &clean, &dest));
    let restored = context(&dest);
    assert_eq!(messages::list(&restored, wid, cid).unwrap_err().status, 410);
    assert!(messages::list(&restored, wid, live["id"].as_str().unwrap()).is_ok());

    // Restore only the project. Export before any regular reader can reconcile it.
    fs::rename(&creator, tmp.path().join("current")).unwrap();
    snapshot(&old, &creator);
    let ledger = creator.join("archive-deletions.json");
    assert!(!ledger.exists());
    let before = fs::read(creator.join("conversations.json")).unwrap();
    let stale = registry::snapshot_deletion_ids(&ctx.projects, wid, b"[]").unwrap_err();
    assert_eq!(stale.status, 409);
    assert_eq!(stale.code, "archive_deletions_stale");
    assert_eq!(stale.message, stale.code, "an internal record refusal carries its code, not English");
    assert!(
        !command("--profile-export", &source, &archive),
        "stale snapshot exported"
    );
    assert!(!archive.exists());
    assert!(
        !ledger.exists(),
        "offline export must not change its source"
    );
    assert_eq!(
        fs::read(creator.join("conversations.json")).unwrap(),
        before
    );

    // Reconciliation hides old stores, but their raw bytes must not travel either.
    assert_eq!(messages::list(&ctx, wid, cid).unwrap_err().status, 410);
    assert!(ledger.exists());
    assert!(
        !command("--profile-export", &source, &archive),
        "hidden data exported"
    );
    assert!(!archive.exists());
}

#[test]
fn copies_the_product_ledgers_drafts_and_attachment_bytes() {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("source");
    let archive = tmp.path().join("copy.cvprofile");
    let target = tmp.path().join("another profile");
    let ctx = context(&source);
    let project = registry::handle(
        &ctx.projects,
        "POST",
        None,
        &Default::default(),
        &json!({"name":"Example"}),
    )
    .unwrap();
    let wid = project["workspace"]["id"].as_str().unwrap();
    let conv = conversations::create(&ctx, wid, &json!({"title":"History"})).unwrap();
    let cid = conv["id"].as_str().unwrap();
    let attachment = attachments::upload(&ctx, wid, &json!({"batchId":"cab_1","fileName":"note.txt","mimeType":"text/plain","contentBase64":"YQpiCg=="})).unwrap();
    let id = attachment["id"].as_str().unwrap();
    let message = serde_json::from_value(json!({"id":"one","conversationId":cid,"role":"user","title":"You","body":"Știință","createdAt":ctx.projects.now,"attachments":[attachment]})).unwrap();
    messages::append(&ctx, wid, cid, &[message], AppendAuthority::Client).unwrap();
    let manifest = ctx.projects.manifest(wid).unwrap();
    studio::ui::handle(&ctx.projects,&manifest,"PATCH",&json!({"conversationId":cid,"composerDraft":{"body":"Unsent","updatedAt":ctx.projects.now}})).unwrap();
    let drafts = studio::ui::read(&ctx.projects, &manifest).unwrap();
    let before = messages::list_raw(&ctx, wid, cid).unwrap();
    let reactions = reactions::change(&ctx, wid, cid, &json!({"target":"answer:run-1","emoji":"heart","on":true})).unwrap();
    fs::write(
        source.join("settings.json"),
        r#"{"theme":"dark","apiKey":"PRIVATE","nested":{"access_token":"PRIVATE"}}"#,
    )
    .unwrap();
    fs::write(source.join(".env"), "PRIVATE").unwrap();
    assert!(command("--profile-export", &source, &archive));
    assert!(!String::from_utf8_lossy(&fs::read(&archive).unwrap()).contains("PRIVATE"));
    fs::rename(&source, tmp.path().join("disconnected")).unwrap();
    fs::create_dir(&target).unwrap();
    assert!(command("--profile-import", &archive, &target));
    let restored = context(&target);
    let m = restored.projects.manifest(wid).unwrap();
    assert_eq!(m["name"], "Example");
    assert_eq!(studio::ui::read(&restored.projects, &m).unwrap(), drafts);
    assert_eq!(messages::list_raw(&restored, wid, cid).unwrap(), before);
    assert_eq!(reactions::read(&restored, wid, cid).unwrap(), reactions);
    assert_eq!(
        attachments::read(&restored, wid, id, None).unwrap().bytes,
        b"a\nb\n"
    );
    assert_eq!(json_file(&target.join("settings.json"))["theme"], "dark");
    assert!(!target.join(".env").exists());
    assert!(!command("--profile-import", &archive, &target));
    assert_eq!(messages::list_raw(&restored, wid, cid).unwrap(), before);
}

#[test]
fn refuses_damage_and_preserves_destinations() {
    let tmp = tempfile::tempdir().unwrap();
    let profile = tmp.path().join("old");
    let archive = tmp.path().join("archive");
    let target = tmp.path().join("empty");
    fs::create_dir(&profile).unwrap();
    fs::write(profile.join("settings.json"), r#"{"theme":"dark"}"#).unwrap();
    assert!(command("--profile-export", &profile, &archive));
    let mut bytes = fs::read(&archive).unwrap();
    assert!(!command("--profile-export", &profile, &archive));
    assert_eq!(fs::read(&archive).unwrap(), bytes);
    bytes[12] ^= 1;
    fs::write(&archive, &bytes).unwrap();
    assert!(!command("--profile-import", &archive, &target));
    assert!(!target.exists());
    fs::write(&archive, &bytes[..10]).unwrap();
    assert!(!command("--profile-import", &archive, &target));
    assert!(!target.exists());
}

#[test]
fn rejects_unsafe_paths_even_when_checksum_matches() {
    use sha2::{Digest, Sha256};
    let tmp = tempfile::tempdir().unwrap();
    let archive = tmp.path().join("archive");
    let target = tmp.path().join("empty");
    fs::create_dir(&target).unwrap();
    for name in [
        "../escape",
        "/absolute",
        r"C:\Windows\outside",
        "settings.json:stream",
        "CON.txt",
        ".creator-workspaces/local-dev/ws/.creator/chat-attachments/../../outside.b64",
        ".creator-workspaces/local-dev/ws/.creator/chat-attachments/b1/CON.b64",
        r".creator-workspaces/local-dev/ws/.creator/chat-attachments/b1/a\..\b.b64",
        "secrets/creator-desktop-secrets.json",
    ] {
        let mut bytes = b"CVPROFILE\x01".to_vec();
        bytes.extend((name.len() as u32).to_le_bytes());
        bytes.extend(2u64.to_le_bytes());
        bytes.extend(name.as_bytes());
        bytes.extend(b"{}");
        bytes.extend(0u32.to_le_bytes());
        bytes.extend(Sha256::digest(&bytes));
        fs::write(&archive, bytes).unwrap();
        assert!(!command("--profile-import", &archive, &target));
        assert_eq!(fs::read_dir(&target).unwrap().count(), 0);
        assert!(!tmp.path().join("escape").exists());
    }
    assert!(!command(
        "--profile-import",
        &archive,
        Path::new("../relative")
    ));
}

#[test]
fn restores_global_studio_state_and_agent_preferences() {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("source");
    let archive = tmp.path().join("profile");
    let dest = tmp.path().join("destination");
    let private = ".creator-workspaces/local-dev/.creator-private/studio-ui-state.json";
    fs::create_dir_all(source.join(private).parent().unwrap()).unwrap();
    fs::write(source.join(private),r#"{"sidebarCollapsed":true,"rendererPreferences":{"codevalanche-studio:app-native-permission:v1:a:b:codex":"full"}}"#).unwrap();
    fs::write(source.join("settings.json"),r#"{"theme":"blue","endpoint":"https://user:PRIVATE@example.invalid","api_token":"PRIVATE","provider":{"environment":{"VENDOR":"PRIVATE"}}}"#).unwrap();
    fs::write(
        source.join("harness-choices.json"),
        r#"{"selected":"manual:example"}"#,
    )
    .unwrap();
    assert!(command("--profile-export", &source, &archive));
    assert!(command("--profile-import", &archive, &dest));
    let state = json_file(&dest.join(private));
    assert_eq!(state["sidebarCollapsed"], true);
    assert_eq!(state["rendererPreferences"], json!({}));
    assert_eq!(
        json_file(&dest.join("harness-choices.json"))["selected"],
        "manual:example"
    );
    assert!(!String::from_utf8_lossy(&fs::read(&archive).unwrap()).contains("PRIVATE"));
}

#[test]
fn generated_and_produced_files_must_survive_without_the_original_workspace() {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("source");
    let archive = tmp.path().join("profile");
    let dest = tmp.path().join("destination");
    let ctx = context(&source);
    let png="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lcB6WQAAAABJRU5ErkJggg==";
    let project = registry::handle(
        &ctx.projects,
        "POST",
        None,
        &Default::default(),
        &json!({"name":"Media"}),
    )
    .unwrap();
    let wid = project["workspace"]["id"].as_str().unwrap();
    let conversation = conversations::create(&ctx, wid, &json!({"title":"Report"})).unwrap();
    let cid = conversation["id"].as_str().unwrap();
    let root = ctx.projects.workspace_dir(wid).unwrap();
    fs::create_dir_all(root.join("reports")).unwrap();
    fs::write(root.join("reports/test.txt"), b"report!").unwrap();
    fs::write(root.join("reports/unrelated.txt"), b"PRIVATE").unwrap();
    let generated = attachments::store_generated(&source.join("generated-images"), png).unwrap();
    let image_id = generated["id"].as_str().unwrap();
    let image_bytes =
        attachments::read_generated(&ctx, wid, image_id, &source.join("generated-images"), None)
            .unwrap()
            .bytes;
    let message=serde_json::from_value(json!({"id":"result","role":"assistant","conversationId":cid,"title":"Report","body":"Delivered","createdAt":ctx.projects.now,
        "attachments":[{"id":"produced:r:reports/test.txt","origin":"agent","sourcePath":"reports/test.txt","sizeBytes":7,"fileName":"test.txt","mimeType":"text/plain","kind":"document"},
        {"id":"generated:r","origin":"agent","generatedImageId":image_id,"sizeBytes":image_bytes.len(),"fileName":"image.png","mimeType":"image/png","kind":"image"}]})).unwrap();
    messages::append(&ctx, wid, cid, &[message], AppendAuthority::Runtime).unwrap();
    assert!(command("--profile-export", &source, &archive));
    fs::rename(root.join("reports/test.txt"), root.join("reports/gone.txt")).unwrap();
    assert!(!command(
        "--profile-export",
        &source,
        &tmp.path().join("broken")
    ));
    assert!(!tmp.path().join("broken").exists());
    fs::rename(&source, tmp.path().join("offline")).unwrap();
    assert!(command("--profile-import", &archive, &dest));
    let restored = context(&dest);
    assert_eq!(
        attachments::read_generated(
            &restored,
            wid,
            image_id,
            &dest.join("generated-images"),
            None
        )
        .unwrap()
        .bytes,
        image_bytes
    );
    assert_eq!(
        attachments::read_produced(&restored, wid, "reports/test.txt", None)
            .unwrap()
            .bytes,
        b"report!"
    );
    assert!(!restored
        .projects
        .workspace_dir(wid)
        .unwrap()
        .join("reports/unrelated.txt")
        .exists());
    assert!(!String::from_utf8_lossy(&fs::read(archive).unwrap()).contains("PRIVATE"));
}

#[test]
fn restored_native_settings_are_parseable_without_the_provider_key() {
    use codevalanche_settings_domain::{default_settings, parse_settings};
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("source");
    let archive = tmp.path().join("archive");
    let dest = tmp.path().join("destination");
    fs::create_dir(&source).unwrap();
    let mut doc = default_settings();
    let row = doc["providers"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|row| row["providerId"] == "openai")
        .unwrap();
    row["activation"] = json!("enabled");
    row["enabled"] = json!(true);
    row["secretRef"] = json!({"secretName":"PRIVATE","version":"one"});
    row["pinnedModelId"] = json!("fictional-model");
    let source_text = doc.to_string();
    parse_settings(&source_text).unwrap();
    fs::write(source.join("settings.json"), source_text).unwrap();
    assert!(command("--profile-export", &source, &archive));
    assert!(!String::from_utf8_lossy(&fs::read(&archive).unwrap()).contains("PRIVATE"));
    assert!(command("--profile-import", &archive, &dest));
    let restored = parse_settings(&fs::read_to_string(dest.join("settings.json")).unwrap())
        .unwrap()
        .settings;
    let row = restored["providers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["providerId"] == "openai")
        .unwrap();
    assert_eq!(row["enabled"], false);
    assert_eq!(row["pinnedModelId"], "fictional-model");
    assert!(row.get("secretRef").is_none());
}

#[test]
fn refuses_a_link_to_an_unrelated_file() {
    let tmp = tempfile::tempdir().unwrap();
    let source = tmp.path().join("source");
    fs::create_dir(&source).unwrap();
    let other = tmp.path().join("outside");
    fs::write(&other, r#"{"data":"PRIVATE"}"#).unwrap();
    fs::hard_link(&other, source.join("settings.json")).unwrap();
    let archive = tmp.path().join("archive");
    assert!(!command("--profile-export", &source, &archive));
    assert!(!archive.exists());
    assert_eq!(json_file(&other)["data"], "PRIVATE");
}

#[test]
fn copies_two_projects_and_opens_every_conversation_without_the_source() {
    use codevalanche_missions::{MissionsStore, NewProject, Settings};
    use codevalanche_store::{Store, StoreOptions};
    let tmp = tempfile::Builder::new()
        .prefix("transfer-")
        .tempdir()
        .unwrap();
    let source = tmp.path().join("source");
    let archive = tmp.path().join("backup.cvprofile");
    let dest = tmp.path().join("restored");
    let database = |root: &Path| {
        let (db, report) = Store::open(
            root.join("codevalanche-store/codevalanche.db"),
            StoreOptions {
                backup_interval: None,
                ..Default::default()
            },
        )
        .unwrap();
        assert!(report.migration_hold.is_none());
        MissionsStore::new(std::sync::Arc::new(db))
    };
    let ctx = context(&source);
    let mut before = Vec::new();
    let store = database(&source);
    for project in ["Fiction A", "Fiction B"] {
        let data = registry::handle(
            &ctx.projects,
            "POST",
            None,
            &Default::default(),
            &json!({"name":project}),
        )
        .unwrap();
        let wid = data["workspace"]["id"].as_str().unwrap();
        let manifest = ctx.projects.manifest(wid).unwrap();
        for n in 0..2 {
            let item = conversations::create(&ctx, wid, &json!({"title":format!("{project} {n}")}))
                .unwrap();
            let cid = item["id"].as_str().unwrap();
            let asset=attachments::upload(&ctx,wid,&json!({"batchId":format!("batch_{n}"),"fileName":"note.txt","mimeType":"text/plain","contentBase64":if n==0{"eA=="}else{"ZGF0YQ=="}})).unwrap();
            let id = asset["id"].as_str().unwrap();
            let rows=(0..3).map(|k|{
                let mut row=json!({"id":format!("row-{n}-{k}"),"conversationId":cid,"role":if k==1{"assistant"}else{"user"},"body":format!("{project} {n} {k}"),"title":"Example","createdAt":ctx.projects.now});
                if k==0 {row["attachments"]=json!([asset]);}
                serde_json::from_value(row).unwrap()
            }).collect::<Vec<_>>();
            messages::append(&ctx, wid, cid, &rows, AppendAuthority::Runtime).unwrap();
            let text = format!("draft {project} {n}");
            studio::ui::handle(&ctx.projects,&manifest,"PATCH",&json!({"conversationId":cid,"composerDraft":{"body":text,"updatedAt":ctx.projects.now}})).unwrap();
            if n == 0 {
                store
                    .ensure_project(NewProject {
                        workspace_id: wid.into(),
                        tenant_id: "local-dev".into(),
                        owner_id: "local-user".into(),
                        coordinator_conversation_id: cid.into(),
                        model_id: None,
                        settings: Settings {
                            goal: project.into(),
                            ..Settings::default()
                        },
                        migrated_from: None,
                    })
                    .unwrap();
            }
            before.push((
                project,
                wid.to_owned(),
                cid.to_owned(),
                id.to_owned(),
                text,
                messages::list_raw(&ctx, wid, cid).unwrap(),
                attachments::read(&ctx, wid, id, None).unwrap().bytes,
            ));
        }
    }
    drop(store);
    let settings = codevalanche_settings_domain::default_settings();
    fs::write(source.join("settings.json"), settings.to_string()).unwrap();
    let env = codevalanche_ai_connections::configured::identity::Env::new(source.to_str());
    let slot =
        codevalanche_ai_connections::configured::identity::ensure_slot(&env, "creator-local")
            .unwrap();
    let isolated = tmp.path().join("unused");
    let invoke = |action: &str, from: &Path, to: &Path| {
        let exe = std::env::var_os("PORTABLE_TEST_SHELL")
            .unwrap_or_else(|| env!("CARGO_BIN_EXE_codevalanche-portable").into());
        let result = Command::new(exe)
            .arg(action)
            .arg(from)
            .arg(to)
            .arg("--test-mode")
            .env("APPDATA", &isolated)
            .env("LOCALAPPDATA", &isolated)
            .env("CODEVALANCHE_DESKTOP_USER_DATA_DIR", &isolated)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stdout)
        );
        assert!(!isolated.exists());
    };
    invoke("--profile-export", &source, &archive);
    fs::rename(&source, tmp.path().join("offline")).unwrap();
    invoke("--profile-import", &archive, &dest);
    let after = context(&dest);
    let store = database(&dest);
    for (name, wid, cid, id, text, rows, bytes) in before {
        let manifest = after.projects.manifest(&wid).unwrap();
        assert_eq!(manifest["name"], name);
        assert_eq!(store.project(&wid).unwrap().unwrap().settings.goal, name);
        assert_eq!(messages::list_raw(&after, &wid, &cid).unwrap(), rows);
        assert_eq!(
            attachments::read(&after, &wid, &id, None).unwrap().bytes,
            bytes
        );
        assert_eq!(
            studio::ui::read(&after.projects, &manifest).unwrap()["composerDrafts"][&cid]["body"],
            text
        );
    }
    drop(store);
    let env = codevalanche_ai_connections::configured::identity::Env::new(dest.to_str());
    assert_eq!(
        codevalanche_ai_connections::configured::identity::read_slot(&env, "creator-local"),
        Some(slot)
    );
    let after = codevalanche_settings_domain::parse_settings(
        &fs::read_to_string(dest.join("settings.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(after.settings["providerOrder"], settings["providerOrder"]);
    eprintln!("Matched 2 projects, 4 conversations, 12 messages, 4 attachments, 4 drafts, 2 missions, settings and a local connection.");
    if std::env::var_os("PORTABLE_KEEP_SAMPLE").is_some() {
        eprintln!("Synthetic sample retained in {}", tmp.keep().display());
    }
}

#[test]
fn refuses_embedded_credentials_in_a_record_without_editing_the_original() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("source");
    let ctx = context(&root);
    let doc = registry::handle(
        &ctx.projects,
        "POST",
        None,
        &Default::default(),
        &json!({"name":"Example"}),
    )
    .unwrap();
    let wid = doc["workspace"]["id"].as_str().unwrap();
    let manifest = ctx
        .projects
        .workspace_dir(wid)
        .unwrap()
        .join(".creator/workspace.json");
    let mut original = json_file(&manifest);
    original["extensions"] = json!({"nested":[{"authorization":"Bearer PRIVATE"}]});
    fs::write(&manifest, original.to_string()).unwrap();
    let archive = tmp.path().join("archive");
    assert!(!command("--profile-export", &root, &archive));
    assert!(!archive.exists());
    assert_eq!(json_file(&manifest), original);
}
