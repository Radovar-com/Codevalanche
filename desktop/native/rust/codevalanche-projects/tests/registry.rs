mod support;
use codevalanche_projects::{registry, ProjectsContext};
use serde_json::{json, Value};
use std::{collections::BTreeMap, fs, path::{Path, PathBuf}};
fn fixture() -> (tempfile::TempDir, ProjectsContext) {
    let base = Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(4).unwrap().join(".fn1-tmp");
    fs::create_dir_all(&base).unwrap();
    let canonical = base.canonicalize().unwrap();
    let spelling = canonical.to_string_lossy();
    let base = PathBuf::from(spelling.strip_prefix(r"\\?\").unwrap_or(&spelling));
    let t = tempfile::tempdir_in(base).unwrap();
    let c = ProjectsContext {
        storage_root: t.path().join("storage"),
        profile_dir: t.path().join("profile"),
        home_dir: t.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-28T12:00:00.000Z".into(),
        authorization: None,
    };
    fs::create_dir_all(&c.home_dir).unwrap();
    (t, c)
}

#[test]
fn adoption_reopen_move_and_replacement_preserve_code() {
    let (_t, c) = fixture();
    let external = c.home_dir.join("project");
    fs::create_dir_all(&external).unwrap();
    fs::write(external.join("keep.bin"), [0, 255, 13, 10]).unwrap();
    let req = json!({"name":"External","fidelityMode":"close","rootDir":external});
    let a = registry::handle(&c, "POST", None, &BTreeMap::new(), &req).unwrap();
    let id = a["workspace"]["id"].as_str().unwrap();
    assert!(!external.join(".creator").exists());
    assert_eq!(a["workspace"]["gitManagement"], "external_read_only");
    let again = registry::handle(&c, "POST", None, &BTreeMap::new(), &req).unwrap();
    assert_eq!(again["existing"], true);
    assert_eq!(again["workspace"]["id"], id);
    let moved = c.home_dir.join("moved");
    fs::rename(&external, &moved).unwrap();
    let moved_result = registry::handle(
        &c,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"External","fidelityMode":"close","rootDir":moved}),
    )
    .unwrap();
    assert_eq!(moved_result["workspace"]["id"], id);
    assert_eq!(fs::read(moved.join("keep.bin")).unwrap(), [0, 255, 13, 10]);
    let old = c.home_dir.join("old");
    fs::rename(&moved, &old).unwrap();
    fs::create_dir(&moved).unwrap();
    let e = registry::read_manifest(&c, id).unwrap_err();
    assert_eq!(e.code, "folder_replaced");
}
#[test]
fn start_request_and_reserved_home_are_idempotent() {
    let (_t, c) = fixture();
    let body = json!({"name":"Start","fidelityMode":"close","startRequestId":"csr_12345678"});
    let a = registry::handle(&c, "POST", None, &BTreeMap::new(), &body).unwrap();
    let b = registry::handle(&c, "POST", None, &BTreeMap::new(), &body).unwrap();
    assert_eq!(a, b);
    let mut q = BTreeMap::new();
    q.insert("startRequestId".into(), "csr_12345678".into());
    let result = registry::handle(&c, "GET", None, &q, &Value::Null).unwrap();
    assert_eq!(result["status"], "ready");
    for _ in 0..2 {
        registry::handle(
            &c,
            "POST",
            None,
            &BTreeMap::new(),
            &json!({"name":"Tasks","fidelityMode":"close","reservedRole":"tasks_home"}),
        )
        .unwrap();
    }
    let list = registry::list(&c).unwrap();
    assert_eq!(
        list.iter()
            .filter(|m| m["reservedRole"] == "tasks_home")
            .count(),
        1
    );
}
#[test]
fn removal_marker_changes_are_visible_immediately() {
    let (_t, c) = fixture();
    let a = registry::handle(
        &c,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Project","fidelityMode":"close"}),
    )
    .unwrap();
    let m = &a["workspace"];
    let p = c
        .workspace_dir(m["id"].as_str().unwrap())
        .unwrap()
        .join("registry-removed.json");
    fs::write(&p,serde_json::to_vec(&json!({"workspaceId":m["id"],"tenantId":c.tenant_id,"removedAt":c.now,"removedBy":c.owner_id,"note":"preserved"})).unwrap()).unwrap();
    assert!(registry::list(&c).unwrap().is_empty());
    fs::remove_file(p).unwrap();
    assert_eq!(registry::list(&c).unwrap().len(), 1);
}
#[test]
fn screenshot_is_durable_before_publication_and_retry_does_not_duplicate() {
    let (_t, c) = fixture();
    let b = json!({"name":"Screenshot","fidelityMode":"close","startRequestId":"csr_screenshot01","startScreenshot":{"fileName":"screen.png","mimeType":"image/png","contentBase64":"iVBORw0KGgoA"}});
    let a = registry::handle(&c, "POST", None, &BTreeMap::new(), &b).unwrap();
    let m = &a["workspace"];
    assert_eq!(m["lifecycle"], "ready");
    assert_eq!(m["imageReference"], "screen.png");
    let metadata = registry::metadata_root(&c, m).unwrap();
    let index: Value = serde_json::from_slice(
        &fs::read(metadata.join(".creator/chat-attachments/index.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(index["attachments"].as_array().unwrap().len(), 1);
    let asset = index["attachments"][0]["assetRelativePath"]
        .as_str()
        .unwrap();
    assert_eq!(
        fs::read_to_string(metadata.join(asset)).unwrap(),
        "iVBORw0KGgoA\n"
    );
    assert_eq!(
        registry::handle(&c, "POST", None, &BTreeMap::new(), &b).unwrap(),
        a
    );
    let bad = json!({"name":"Invalid","fidelityMode":"close","startRequestId":"csr_badimage01","startScreenshot":{"fileName":"screen.jpg","mimeType":"image/png","contentBase64":"iVBORw0KGgoA"}});
    let e = registry::handle(&c, "POST", None, &BTreeMap::new(), &bad).unwrap_err();
    assert_eq!(e.code, "attachment_mime_extension_mismatch");
    assert_eq!(registry::list(&c).unwrap().len(), 1);
}
#[test]
fn deletion_and_duplication_preserve_code_bytes() {
    let (_t, c) = fixture();
    let a = registry::handle(
        &c,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Source","fidelityMode":"close"}),
    )
    .unwrap();
    let source = &a["workspace"];
    let source_root = c.workspace_dir(source["id"].as_str().unwrap()).unwrap();
    fs::write(source_root.join("binary.bin"), [0, 255, 1]).unwrap();
    fs::write(source_root.join(".env"), b"secret").unwrap();
    let copy =
        registry::duplicate(&c, source["id"].as_str().unwrap(), &json!({"name":"Copy"})).unwrap();
    let root = c.workspace_dir(copy["id"].as_str().unwrap()).unwrap();
    assert_eq!(fs::read(root.join("binary.bin")).unwrap(), [0, 255, 1]);
    assert!(!root.join(".env").exists());
    let before = fs::read(root.join("README.md")).unwrap();
    let deleted = registry::handle(
        &c,
        "DELETE",
        copy["id"].as_str(),
        &BTreeMap::new(),
        &Value::Null,
    )
    .unwrap();
    assert_eq!(deleted["result"]["kind"], "in_app_data");
    assert_eq!(deleted["result"]["warnings"], json!([]));
    assert_eq!(fs::read(root.join("README.md")).unwrap(), before);
    assert!(!root.join(".creator").exists());
    assert!(root.join("registry-removed.json").exists());
    let marker: Value =
        serde_json::from_slice(&fs::read(root.join("registry-removed.json")).unwrap()).unwrap();
    assert_eq!(marker["appDataDeletedAt"], c.now);
    assert_eq!(registry::list(&c).unwrap().len(), 1);
}
#[test]
fn folders_and_projects_preferences_retain_other_settings() {
    let (_t, c) = fixture();
    fs::create_dir_all(&c.profile_dir).unwrap();
    let original = json!({"schemaVersion":"1.0.0","providers":[{"providerId":"openai","enabled":false,"sentinel":"retained"}],"appearance":{"theme":"dark"},"projects":{"extra":17,"lastAddProjectDirectory":""}});
    fs::write(
        c.profile_dir.join("settings.json"),
        serde_json::to_vec_pretty(&original).unwrap(),
    )
    .unwrap();
    for name in ["Zoo", ".hidden", "AppData", "node_modules", "Repo"] {
        fs::create_dir(c.home_dir.join(name)).unwrap();
    }
    fs::create_dir(c.home_dir.join("Repo/.git")).unwrap();
    let listing = codevalanche_projects::folders::handle(&c, &BTreeMap::new()).unwrap();
    assert_eq!(
        listing["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v["name"].as_str().unwrap())
            .collect::<Vec<_>>(),
        vec!["Repo", "Zoo"]
    );
    let mut q = BTreeMap::new();
    q.insert("path".into(), c.storage_root.to_string_lossy().into_owned());
    assert_eq!(
        codevalanche_projects::folders::handle(&c, &q).unwrap()["reason"],
        "outside_allowed_roots"
    );
    let external = c.home_dir.join("Zoo");
    registry::handle(
        &c,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Adopt","fidelityMode":"close","rootDir":external}),
    )
    .unwrap();
    let after: Value =
        serde_json::from_slice(&fs::read(c.profile_dir.join("settings.json")).unwrap()).unwrap();
    assert_eq!(after["providers"], original["providers"]);
    assert_eq!(after["appearance"], original["appearance"]);
    assert_eq!(after["projects"]["extra"], 17);
    assert_eq!(
        after["projects"]["lastAddProjectDirectory"],
        c.home_dir.to_string_lossy().as_ref()
    );
}
#[test]
fn cross_tenant_manifest_is_not_normalized_into_membership() {
    let (_t, c) = fixture();
    let a = registry::handle(
        &c,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Source","fidelityMode":"close"}),
    )
    .unwrap();
    let mut m = a["workspace"].clone();
    let id = m["id"].as_str().unwrap().to_string();
    m["tenantId"] = json!("other-tenant");
    let file = c
        .workspace_dir(&id)
        .unwrap()
        .join(".creator/workspace.json");
    fs::write(file, serde_json::to_vec(&m).unwrap()).unwrap();
    assert_eq!(registry::read_manifest(&c, &id).unwrap_err().status, 404);
    assert!(registry::list(&c).unwrap().is_empty());
}

#[test]
fn live_driver_refuses_delete_before_any_bytes_move() {
    let (_t, c) = fixture();
    let a = registry::handle(
        &c,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Running","fidelityMode":"close"}),
    )
    .unwrap();
    let m = &a["workspace"];
    let root = c.workspace_dir(m["id"].as_str().unwrap()).unwrap();
    let driver = json!({"v":1,"driverRunId":"cwad_running","ownerId":c.owner_id,"conversationId":"default","concurrency":"workspace_writer","processId":std::process::id(),"startedAt":c.now,"heartbeatAt":c.now,"expiresAt":"2026-10-29T12:00:00.000Z","lifecycle":"running"});
    codevalanche_projects::readiness::write_active_metadata(&c, m, &driver).unwrap();
    let e = registry::handle(
        &c,
        "DELETE",
        m["id"].as_str(),
        &BTreeMap::new(),
        &Value::Null,
    )
    .unwrap_err();
    assert_eq!(e.code, "project_delete_running");
    assert!(root.join(".creator/workspace.json").exists());
    assert!(!root.join("registry-removed.json").exists());
}
#[cfg(windows)]
#[test]
fn junction_adoption_and_deletion_targets_are_refused() {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    let (_t, c) = fixture();
    let source = c.home_dir.join("source");
    fs::create_dir(&source).unwrap();
    fs::write(source.join("keep.txt"), b"source").unwrap();
    let junction = c.home_dir.join("junction");
    let o = Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&junction)
        .arg(&source)
        .creation_flags(0x08000000)
        .output()
        .unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let r = registry::handle(
        &c,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Junction","rootDir":junction,"fidelityMode":"close"}),
    );
    assert_eq!(r.unwrap_err().code, "folder_invalid");
    fs::remove_dir(&junction).unwrap();
    let a = registry::handle(
        &c,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Target","fidelityMode":"close"}),
    )
    .unwrap();
    let m = &a["workspace"];
    let root = c.workspace_dir(m["id"].as_str().unwrap()).unwrap();
    let nested = root.join(".creator").join("linked");
    let o = Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&nested)
        .arg(&source)
        .creation_flags(0x08000000)
        .output()
        .unwrap();
    assert!(
        o.status.success(),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&o.stdout),
        String::from_utf8_lossy(&o.stderr)
    );
    let e = registry::handle(
        &c,
        "DELETE",
        m["id"].as_str(),
        &BTreeMap::new(),
        &Value::Null,
    )
    .unwrap_err();
    assert_eq!(e.code, "project_delete_links_present");
    assert_eq!(fs::read(source.join("keep.txt")).unwrap(), b"source");
    assert!(root.join(".creator/workspace.json").exists());
    fs::remove_dir(nested).unwrap();
}

#[test]
fn native_settings_writer_waits_for_retained_node_lock_and_preserves_acl() {
    use std::io::{BufRead, BufReader};
    use std::time::Instant;
    let (_t, c) = fixture();
    fs::create_dir_all(&c.profile_dir).unwrap();
    fs::write(c.profile_dir.join("settings.json"),serde_json::to_vec(&json!({"schemaVersion":"1.0.0","providers":[],"projects":{"lastAddProjectDirectory":""},"sentinel":"keep"})).unwrap()).unwrap();
    let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../..");
    let script = "import {pathToFileURL} from 'node:url';const {withCodevalancheDesktopSettingsWriteLock}=await import(pathToFileURL(process.argv[1]));await withCodevalancheDesktopSettingsWriteLock(process.argv[2],async()=>{console.log('HELD');await new Promise(r=>setTimeout(r,600));});";
    let mut command = std::process::Command::new(support::pinned_node(&repo));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut child = command
        .current_dir(&repo)
        .arg("--input-type=module")
        .arg("-e")
        .arg(script)
        .arg(repo.join("compat/motor-node/workspace-activity-git/codevalancheDesktopSettingsApiContract.mts"))
        .arg(c.profile_dir.join("settings.json"))
        .env(
            "CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH",
            // FN1_KERNEL_HOST_PATH names a built native host where the Windows
            // shared target layout is absent (Linux, macOS).
            std::env::var_os("FN1_KERNEL_HOST_PATH").unwrap_or_else(|| {
                r"C:\Users\dev\Desktop\SampleApp\_cargo-target-fn\release\codevalanche-native-host.exe".into()
            }),
        )
        .env("CODEVALANCHE_WORKSPACE_ROOT", &c.storage_root)
        .env("CODEVALANCHE_DESKTOP_USER_DATA_DIR", &c.profile_dir)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut line = String::new();
    stdout.read_line(&mut line).unwrap();
    assert_eq!(line.trim(), "HELD");
    let start = Instant::now();
    codevalanche_projects::preferences::remember(&c, &c.home_dir.join("project")).unwrap();
    assert!(
        start.elapsed().as_millis() >= 450,
        "shared Settings lock did not wait"
    );
    assert!(child.wait().unwrap().success());
    let after: Value =
        serde_json::from_slice(&fs::read(c.profile_dir.join("settings.json")).unwrap()).unwrap();
    assert_eq!(after["sentinel"], "keep");
    assert!(!c.profile_dir.join("settings.json.write.lock").exists());
    #[cfg(windows)]
    {
        use codevalanche_account_credential_authority::profile_acl::{self, profile_files};
        let sid = profile_acl::current_user_sid().unwrap();
        let descriptor =
            profile_acl::read_descriptor(&c.profile_dir.join("settings.json")).unwrap();
        assert!(
            profile_files::file_is_private(&descriptor, &sid),
            "Settings must grant only the current user, got protected={} and principals {:?}",
            descriptor.protected(),
            descriptor
                .aces()
                .iter()
                .map(|ace| match ace.sid.as_str() {
                    _ if ace.sid.eq_ignore_ascii_case(&sid) => "current user",
                    "SY" | "S-1-5-18" => "system",
                    "OW" | "S-1-3-4" => "owner rights",
                    _ => "other principal",
                })
                .collect::<Vec<_>>(),
        );
    }
}
#[test]
fn manifest_open_recovers_completed_mutation_and_returns_new_timestamp() {
    use sha2::{Digest, Sha256};
    let (_t, c) = fixture();
    let a = registry::handle(
        &c,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Recover"}),
    )
    .unwrap();
    let id = a["workspace"]["id"].as_str().unwrap();
    let root = c.workspace_dir(id).unwrap();
    let bytes = b"completed\n";
    fs::write(root.join("recover.txt"), bytes).unwrap();
    let later = "2026-10-28T13:00:00.000Z";
    let journal = json!({"version":1,"workspaceId":id,"runId":"recover-run","source":"assistant","actor":"assistant","summary":"Recovery fixture","files":[{"relativePath":"recover.txt","action":"write","contentSha256":format!("{:x}",Sha256::digest(bytes)),"previousContentSha256":null}],"turnId":null,"createdAt":later});
    fs::write(
        root.join(".creator/mutation-journal.json"),
        serde_json::to_vec(&journal).unwrap(),
    )
    .unwrap();
    assert_eq!(
        registry::read_manifest_raw(&c, id).unwrap()["updatedAt"],
        c.now
    );
    assert_eq!(registry::read_manifest(&c, id).unwrap()["updatedAt"], later);
    assert!(!root.join(".creator/mutation-journal.json").exists());
}
#[test]
fn scheduled_project_requires_owner_service_and_calls_it_after_staging() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    struct Automation {
        count: AtomicUsize,
        id: String,
    }
    impl registry::ProjectAutomationService for Automation {
        fn prepare_project_deletion(
            &self,
            _: &ProjectsContext,
            _: &[PathBuf],
        ) -> codevalanche_projects::ProjectsResult<()> {
            self.count.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
        fn retire_project_authorities(
            &self,
            c: &ProjectsContext,
            _: &[PathBuf],
        ) -> codevalanche_projects::ProjectsResult<Vec<String>> {
            assert!(!c
                .workspace_dir(&self.id)?
                .join(".creator/automations.json")
                .exists());
            self.count.fetch_add(1, Ordering::SeqCst);
            Ok(vec!["retired".into()])
        }
    }
    let (_t, c) = fixture();
    let a = registry::handle(
        &c,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Scheduled"}),
    )
    .unwrap();
    let id = a["workspace"]["id"].as_str().unwrap();
    let root = c.workspace_dir(id).unwrap();
    fs::write(
        root.join(".creator/automations.json"),
        b"{\"automations\":[]}",
    )
    .unwrap();
    fs::create_dir_all(c.profile_dir.join("automation-delivery")).unwrap();
    fs::write(
        c.profile_dir.join("automation-delivery/authority-v1.json"),
        b"{\"authorities\":{\"ambiguous\":{\"projection\":{}}}}",
    )
    .unwrap();
    let e = registry::handle(&c, "DELETE", Some(id), &BTreeMap::new(), &Value::Null).unwrap_err();
    assert_eq!(e.code, "project_automation_service_required");
    assert!(root.join(".creator/workspace.json").exists());
    let service = Automation {
        count: AtomicUsize::new(0),
        id: id.into(),
    };
    let r = registry::handle_with_services(
        &c,
        "DELETE",
        Some(id),
        &BTreeMap::new(),
        &Value::Null,
        &codevalanche_projects::preferences::ExistingProjectsSettings,
        &service,
    )
    .unwrap();
    assert_eq!(r["result"]["warnings"], json!([]));
    assert_eq!(service.count.load(Ordering::SeqCst), 2);
}
#[test]
fn interrupted_internal_deletion_resumes_from_bound_intent() {
    use sha2::{Digest, Sha256};
    let (_t, c) = fixture();
    let a = registry::handle(
        &c,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Interrupted"}),
    )
    .unwrap();
    let m = &a["workspace"];
    let id = m["id"].as_str().unwrap();
    let root = c.workspace_dir(id).unwrap();
    let raw = fs::read(root.join(".creator/workspace.json")).unwrap();
    let code = fs::read(root.join("README.md")).unwrap();
    let stage = root.join(".creator.deleting-deadbeef");
    let intent = json!({"v":1,"tenantId":c.tenant_id,"workspaceId":id,"kind":"in_app_data","createdAt":c.now,"requestedBy":c.owner_id,"registryDir":root,"metadataDir":root.join(".creator"),"stagedPath":stage,"codeFolders":[root],"manifestSha256":format!("{:x}",Sha256::digest(raw)),"name":"Interrupted","resource":{"tenantId":c.tenant_id,"ownerId":c.owner_id,"id":id,"projectContextId":null}});
    fs::write(
        root.join("registry-deletion-intent.json"),
        serde_json::to_vec(&intent).unwrap(),
    )
    .unwrap();
    fs::rename(root.join(".creator"), &stage).unwrap();
    let r = registry::handle(&c, "DELETE", Some(id), &BTreeMap::new(), &Value::Null).unwrap();
    assert_eq!(r["result"]["alreadyDeleted"], true);
    assert!(!stage.exists());
    assert!(!root.join("registry-deletion-intent.json").exists());
    assert_eq!(fs::read(root.join("README.md")).unwrap(), code);
    assert!(root.join("registry-removed.json").is_file());
}
#[test]
fn legacy_adopted_metadata_migrates_without_modifying_source() {
    let (_t, c) = fixture();
    let external = c.home_dir.join("legacy");
    fs::create_dir(&external).unwrap();
    let a = registry::handle(
        &c,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Legacy","rootDir":external}),
    )
    .unwrap();
    let id = a["workspace"]["id"].as_str().unwrap();
    let root = c.workspace_dir(id).unwrap();
    let manifest = fs::read(root.join(".creator/workspace.json")).unwrap();
    fs::create_dir(external.join(".creator")).unwrap();
    fs::write(external.join(".creator/workspace.json"), &manifest).unwrap();
    fs::write(external.join(".creator/keep.json"), b"{\"legacy\":true}\n").unwrap();
    fs::remove_file(root.join(".creator/workspace.json")).unwrap();
    fs::write(
        root.join(".creator/workspace-root.json"),
        serde_json::to_vec(&json!({"rootDir":external})).unwrap(),
    )
    .unwrap();
    let m = registry::get(&c, id).unwrap();
    assert_eq!(m["gitManagement"], "external_read_only");
    assert_eq!(
        fs::read(external.join(".creator/workspace.json")).unwrap(),
        manifest
    );
    assert_eq!(
        fs::read(root.join(".creator/keep.json")).unwrap(),
        b"{\"legacy\":true}\n"
    );
    let pointer: Value =
        serde_json::from_slice(&fs::read(root.join(".creator/workspace-root.json")).unwrap())
            .unwrap();
    assert_eq!(pointer["schemaVersion"], 2);
}
#[test]
fn first_run_settings_requires_settings_owner_without_creating_partial_file() {
    let (_t, c) = fixture();
    let err =
        codevalanche_projects::preferences::remember(&c, &c.home_dir.join("project")).unwrap_err();
    assert_eq!(err.code, "projects_settings_service_required");
    assert!(!c.profile_dir.join("settings.json").exists());
}

#[test]
fn deletion_settles_stranded_runs_first_and_keeps_the_project_folder() {
    use std::sync::atomic::{AtomicBool, Ordering};
    struct Stranded {
        settled: AtomicBool,
    }
    struct Quiet;
    impl registry::ProjectQuiescence for Quiet {
        fn check_current(&self) -> codevalanche_projects::ProjectsResult<()> {
            Ok(())
        }
    }
    impl registry::ProjectLifecycleService for Stranded {
        fn settle_stranded_runs(&self, _: &ProjectsContext, _: &str, roots: &[PathBuf]) {
            assert!(!roots.is_empty());
            self.settled.store(true, Ordering::SeqCst);
        }
        fn quiesce_project(
            &self,
            _: &ProjectsContext,
            _: &registry::ProjectLifecycleScope,
        ) -> codevalanche_projects::ProjectsResult<Box<dyn registry::ProjectQuiescence>> {
            // An interrupted run nobody settled would block the deletion forever.
            if !self.settled.load(Ordering::SeqCst) {
                return Err(codevalanche_projects::ProjectsError::new(
                    409,
                    "project_delete_running",
                    "project_delete_running",
                ));
            }
            Ok(Box::new(Quiet))
        }
    }
    let (_t, c) = fixture();
    let a = registry::handle(&c, "POST", None, &BTreeMap::new(), &json!({"name":"Stranded"})).unwrap();
    let id = a["workspace"]["id"].as_str().unwrap();
    let root = c.workspace_dir(id).unwrap();
    fs::write(root.join("code.txt"), b"keep me").unwrap();
    fs::create_dir_all(root.join("src")).unwrap();
    fs::write(root.join("src/main.rs"), b"fn main() {}").unwrap();
    fs::write(
        root.join(".creator/conversations.json"),
        br#"{"conversations":[{"id":"cwc_one"}]}"#,
    )
    .unwrap();
    let service = Stranded {
        settled: AtomicBool::new(false),
    };
    let r = registry::handle_with_runtime_services(
        &c,
        "DELETE",
        Some(id),
        &BTreeMap::new(),
        &Value::Null,
        &codevalanche_projects::preferences::ExistingProjectsSettings,
        &registry::NoScheduledProjectAuthorities,
        &service,
    )
    .unwrap();
    assert_eq!(r["result"]["ok"], true);
    // Everything Codevalanche kept for it is gone, conversations included.
    assert!(!root.join(".creator").exists());
    let leftovers: Vec<_> = fs::read_dir(&root)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|n| n.starts_with(".creator"))
        .collect();
    assert!(leftovers.is_empty(), "{leftovers:?}");
    // The project's own files are untouched.
    assert_eq!(fs::read(root.join("code.txt")).unwrap(), b"keep me");
    assert_eq!(fs::read(root.join("src/main.rs")).unwrap(), b"fn main() {}");
}

// Maintainer, 24 Nov 2026: Remove project deleted the project's data folder, and
// with it the only list of its chats. The agent journal's text and the AI
// tools' session files of those chats could never be found again. The ids of
// its chats (listed and already deleted) are now kept in the profile before
// the folder goes, and the deletion tells its lifecycle owner afterwards.
#[test]
fn deletion_keeps_the_ids_of_the_projects_chats_for_their_other_owners() {
    use std::sync::Mutex;
    struct Quiet;
    impl registry::ProjectQuiescence for Quiet {
        fn check_current(&self) -> codevalanche_projects::ProjectsResult<()> {
            Ok(())
        }
    }
    #[derive(Default)]
    struct Told {
        deleted: Mutex<Vec<(String, bool)>>,
    }
    impl registry::ProjectLifecycleService for Told {
        fn quiesce_project(
            &self,
            _: &ProjectsContext,
            _: &registry::ProjectLifecycleScope,
        ) -> codevalanche_projects::ProjectsResult<Box<dyn registry::ProjectQuiescence>> {
            Ok(Box::new(Quiet))
        }
        fn project_deleted(&self, ctx: &ProjectsContext, workspace_id: &str) {
            // Told after the folder is gone, with the list already written.
            let listed = registry::deleted_project_chats(ctx).contains_key(workspace_id);
            self.deleted.lock().unwrap().push((workspace_id.to_owned(), listed));
        }
    }
    let (_t, c) = fixture();
    let delete = |id: &str, service: &Told| {
        registry::handle_with_runtime_services(
            &c,
            "DELETE",
            Some(id),
            &BTreeMap::new(),
            &Value::Null,
            &codevalanche_projects::preferences::ExistingProjectsSettings,
            &registry::NoScheduledProjectAuthorities,
            service,
        )
        .unwrap()
    };
    let project = |name: &str, conversations: &str, tombstones: Option<&str>| {
        let made = registry::handle(&c, "POST", None, &BTreeMap::new(), &json!({ "name": name })).unwrap();
        let id = made["workspace"]["id"].as_str().unwrap().to_owned();
        let creator = c.workspace_dir(&id).unwrap().join(".creator");
        fs::write(creator.join("conversations.json"), conversations).unwrap();
        if let Some(tombstones) = tombstones {
            fs::write(creator.join("archive-deletions.json"), tombstones).unwrap();
        }
        id
    };
    assert!(registry::deleted_project_chats(&c).is_empty());
    let first = project(
        "First",
        r#"{"conversations":[{"id":"default","title":"SECRETTITLE"},{"id":"cwc_live"}]}"#,
        Some(r#"[{"conversationId":"cwc_gone","projectId":"p","deletedAt":"2026-10-10T20:09:09.908Z","runIds":["run_1"]}]"#),
    );
    let second = project("Second", r#"{"conversations":[{"id":"default"}]}"#, None);
    let kept = project("Kept", r#"{"conversations":[{"id":"default"},{"id":"cwc_kept"}]}"#, None);

    let service = Told::default();
    assert_eq!(delete(&first, &service)["result"]["ok"], true);
    assert_eq!(delete(&second, &service)["result"]["ok"], true);
    assert_eq!(*service.deleted.lock().unwrap(), vec![(first.clone(), true), (second.clone(), true)]);

    let ids = |list: &[&str]| list.iter().map(|id| id.to_string()).collect::<std::collections::BTreeSet<_>>();
    let listed = registry::deleted_project_chats(&c);
    assert_eq!(listed.len(), 2, "{listed:?}");
    assert_eq!(listed[&first], ids(&["cwc_gone", "cwc_live", "default"]), "listed chats and the ones deleted before");
    assert_eq!(listed[&second], ids(&["default"]), "each project's own `default`, under its own project");
    assert!(!listed.contains_key(&kept), "a project that is still there is not listed");
    let file = fs::read_to_string(c.profile_dir.join("deleted-project-chats.json")).unwrap();
    assert!(!file.contains("SECRETTITLE") && !file.contains("run_1"), "ids only: {file}");

    // Another account sees none of them.
    let mut other = c.clone();
    other.tenant_id = "acct-0123456789abcdef".into();
    assert!(registry::deleted_project_chats(&other).is_empty());
    assert!(!registry::forget_deleted_project(&other, &first).unwrap());

    // Handled everywhere: the project leaves the list, and the file goes with the last one.
    assert!(registry::forget_deleted_project(&c, &first).unwrap());
    assert!(!registry::forget_deleted_project(&c, &first).unwrap(), "once");
    assert_eq!(registry::deleted_project_chats(&c).keys().collect::<Vec<_>>(), vec![&second]);
    assert!(registry::forget_deleted_project(&c, &second).unwrap());
    assert!(!c.profile_dir.join("deleted-project-chats.json").exists());

    // A maintenance tool, for a project folder no route can see: the same
    // list, from the project's `.creator` folder, before the tool deletes it.
    let orphan = c.home_dir.join("old-profile/cws_orphan/.creator");
    fs::create_dir_all(&orphan).unwrap();
    fs::write(orphan.join("conversations.json"), r#"{"conversations":[{"id":"default"},{"id":"cwc_orphan"}]}"#).unwrap();
    fs::write(orphan.join("archive-deletions.json"), r#"[{"conversationId":"cwc_orphan_gone"}]"#).unwrap();
    assert_eq!(registry::remember_project_chats(&c, "cws_orphan", &orphan), 3);
    assert_eq!(registry::remember_project_chats(&c, "cws_orphan", &orphan), 3, "again adds nothing");
    assert_eq!(registry::deleted_project_chats(&c)["cws_orphan"], ids(&["cwc_orphan", "cwc_orphan_gone", "default"]));
    assert_eq!(registry::remember_project_chats(&c, "cws_empty", &c.home_dir.join("nowhere/.creator")), 0, "nothing to keep, nothing listed");
    assert!(!registry::deleted_project_chats(&c).contains_key("cws_empty"));
}

// DRUM-ZI-28n (Maintainer's log, 28 Nov): one project deletion held the app 54 s,
// and the notifications and other projects waited behind it the whole time:
// the deletion held the one Files lock that every project read takes.
#[test]
fn while_one_project_is_deleted_slowly_another_project_and_the_notifications_answer_at_once() {
    use std::sync::mpsc;
    use std::time::{Duration, Instant};
    struct Quiet;
    impl registry::ProjectQuiescence for Quiet {
        fn check_current(&self) -> codevalanche_projects::ProjectsResult<()> {
            Ok(())
        }
    }
    struct Slow(std::sync::Mutex<Option<mpsc::Sender<()>>>);
    impl registry::ProjectLifecycleService for Slow {
        fn quiesce_project(
            &self,
            _: &ProjectsContext,
            _: &registry::ProjectLifecycleScope,
        ) -> codevalanche_projects::ProjectsResult<Box<dyn registry::ProjectQuiescence>> {
            if let Some(started) = self.0.lock().unwrap().take() {
                let _ = started.send(());
            }
            std::thread::sleep(Duration::from_millis(1500));
            Ok(Box::new(Quiet))
        }
    }
    let (_t, c) = fixture();
    let made = |name: &str| {
        registry::handle(&c, "POST", None, &BTreeMap::new(), &json!({"name":name})).unwrap()["workspace"]["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let (deleted, other) = (made("Deleted slowly"), made("Still open"));
    let (started, waiting) = mpsc::channel();
    let deleting = {
        let c = c.clone();
        std::thread::spawn(move || {
            let service = Slow(std::sync::Mutex::new(Some(started)));
            registry::handle_with_runtime_services(
                &c,
                "DELETE",
                Some(&deleted),
                &BTreeMap::new(),
                &Value::Null,
                &codevalanche_projects::preferences::ExistingProjectsSettings,
                &registry::NoScheduledProjectAuthorities,
                &service,
            )
            .unwrap()
        })
    };
    waiting.recv().unwrap();
    let asked = Instant::now();
    assert_eq!(registry::get(&c, &other).unwrap()["id"], other.as_str());
    codevalanche_projects::notifications::handle(&c, "GET", "unread-notifications", &BTreeMap::new(), &Value::Null).unwrap();
    let waited = asked.elapsed();
    assert!(waited < Duration::from_millis(700), "the other project and the notifications waited {waited:?}");
    assert_eq!(deleting.join().unwrap()["result"]["ok"], true);
}

// DRUM-ZI-28n: while a project was deleted, creating or renaming another
// project waited for the whole deletion (it held the registry for its length).
#[test]
fn while_one_project_is_deleted_slowly_another_project_can_be_created_and_renamed_at_once() {
    use std::sync::mpsc;
    use std::time::{Duration, Instant};
    struct Quiet;
    impl registry::ProjectQuiescence for Quiet {
        fn check_current(&self) -> codevalanche_projects::ProjectsResult<()> {
            Ok(())
        }
    }
    struct Slow(std::sync::Mutex<Option<mpsc::Sender<()>>>);
    impl registry::ProjectLifecycleService for Slow {
        fn quiesce_project(
            &self,
            _: &ProjectsContext,
            _: &registry::ProjectLifecycleScope,
        ) -> codevalanche_projects::ProjectsResult<Box<dyn registry::ProjectQuiescence>> {
            if let Some(started) = self.0.lock().unwrap().take() {
                let _ = started.send(());
            }
            std::thread::sleep(Duration::from_millis(1500));
            Ok(Box::new(Quiet))
        }
    }
    let (_t, c) = fixture();
    let made = |name: &str| {
        registry::handle(&c, "POST", None, &BTreeMap::new(), &json!({"name":name})).unwrap()["workspace"]["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let (deleted, other) = (made("Deleted slowly"), made("Renamed meanwhile"));
    let (started, waiting) = mpsc::channel();
    let deleting = {
        let (c, deleted) = (c.clone(), deleted.clone());
        std::thread::spawn(move || {
            let service = Slow(std::sync::Mutex::new(Some(started)));
            registry::handle_with_runtime_services(
                &c,
                "DELETE",
                Some(&deleted),
                &BTreeMap::new(),
                &Value::Null,
                &codevalanche_projects::preferences::ExistingProjectsSettings,
                &registry::NoScheduledProjectAuthorities,
                &service,
            )
            .unwrap()
        })
    };
    waiting.recv().unwrap();
    let asked = Instant::now();
    let renamed = registry::handle(&c, "PATCH", Some(&other), &BTreeMap::new(), &json!({"name":"Renamed at once"})).unwrap();
    assert_eq!(renamed["workspace"]["name"], "Renamed at once");
    made("Created meanwhile");
    let waited = asked.elapsed();
    assert!(waited < Duration::from_millis(700), "renaming and creating waited {waited:?}");
    // The project being deleted itself is not changed meanwhile.
    let refused = registry::handle(&c, "PATCH", Some(&deleted), &BTreeMap::new(), &json!({"name":"Too late"})).unwrap_err();
    assert_eq!(refused.status, 409, "{refused:?}");
    assert_eq!(deleting.join().unwrap()["result"]["ok"], true);
}
