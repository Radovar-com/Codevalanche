mod common;
use common::*;
use creator_native_updates::{HttpRequest, HttpResponse, HttpTransport, NativeUpdateService};
use serde_json::json;
use std::{
    fs,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
};

#[test]
fn status_get_refreshes_feed_and_known_refusal_uses_current_build_fallback() {
    let root = Root::new();
    let (service, transport) = service(&root, body());
    let (status, reply) = service.handle_status();
    assert_eq!(status, 200);
    assert_eq!(reply["status"]["available"], true);
    assert_eq!(service.snapshot()["status"], "idle");
    *transport.document.lock().unwrap() = json!({"version":"99.0.0"});
    let (status, reply) = service.handle_status();
    assert_eq!(status, 200);
    assert_eq!(reply["status"]["available"], false);
    assert_eq!(reply["status"]["latestVersion"], "1.0.0");
    assert_eq!(transport.requests.lock().unwrap().len(), 2);
}

#[test]
fn badge_same_version_different_commit_and_unready_feed_keep_established_status_semantics() {
    let root = Root::new();
    let mut document = body();
    document["version"] = json!("1.0.0");
    let (doc, key) = sign(document);
    let transport = MemoryTransport::new(doc);
    let mut configuration = config(&root);
    configuration.current_commit = "b".repeat(40);
    let service = NativeUpdateService::new_for_test(configuration, vec![key], transport.clone());
    assert_eq!(service.handle_status().1["status"]["available"], true);
    assert_eq!(service.snapshot()["status"], "idle");
    let mut document = body();
    document["autoUpdateReady"] = json!(false);
    *transport.document.lock().unwrap() = sign(document).0;
    assert_eq!(service.handle_status().1["status"]["available"], true);
    assert_eq!(service.snapshot()["status"], "idle");
    assert_eq!(service.snapshot()["failureCode"], "");
}

#[test]
fn unexpected_fallback_file_failure_remains_500_application_error() {
    let root = Root::new();
    let mut configuration = config(&root);
    configuration.feed = None;
    configuration.release_manifest_path = Some(root.0.join("missing-manifest.json"));
    let service = NativeUpdateService::new(configuration);
    let (status, reply) = service.handle_status();
    assert_eq!(status, 500);
    assert_eq!(
        reply,
        json!({"ok":false,"error":"update_failed","errorInfo":{"code":"update_failed","area":"updates","messageKey":"errors.updates.failed","retryable":true}})
    );
}

struct StatusReadTransport {
    base: Arc<MemoryTransport>,
    outage: AtomicBool,
}
impl HttpTransport for StatusReadTransport {
    fn get(&self, request: HttpRequest) -> Result<HttpResponse, String> {
        if request.url.contains("feed") && self.outage.load(Ordering::SeqCst) {
            return Err("origin unavailable".into());
        }
        self.base.get(request)
    }
}
fn staged_bytes(root: &Root) -> Vec<(String, Vec<u8>)> {
    let directory = root.0.join("updates/1.2.0");
    if !directory.exists() {
        return vec![];
    }
    let mut files: Vec<_> = fs::read_dir(directory)
        .unwrap()
        .map(|entry| {
            let entry = entry.unwrap();
            assert!(entry.file_type().unwrap().is_file());
            (
                entry.file_name().to_string_lossy().into_owned(),
                fs::read(entry.path()).unwrap(),
            )
        })
        .collect();
    files.sort_by(|a, b| a.0.cmp(&b.0));
    files
}

#[test]
fn status_get_preserves_downloader_snapshot_and_staging_across_source_results() {
    for prior in ["available", "paused", "ready_to_install"] {
        for source in [
            "outage",
            "ineligible-rollout",
            "same-offer",
            "unready-offer",
        ] {
            let root = Root::new();
            let (document, key) = sign(body());
            let base = MemoryTransport::new(document);
            let transport = Arc::new(StatusReadTransport {
                base: base.clone(),
                outage: AtomicBool::new(false),
            });
            let service =
                NativeUpdateService::new_for_test(config(&root), vec![key], transport.clone());
            assert!(service.check().ok);
            if prior == "paused" {
                let directory = root.0.join("updates/1.2.0");
                fs::create_dir_all(&directory).unwrap();
                fs::write(directory.join("installer.part"), &PAYLOAD[..7]).unwrap();
                service.recover();
            } else if prior == "ready_to_install" {
                assert!(service.download().ok);
                service.settle();
            }
            assert_eq!(service.snapshot()["status"], prior);
            let before = service.snapshot();
            let files = staged_bytes(&root);
            let events = Arc::new(AtomicUsize::new(0));
            let output = events.clone();
            let _subscription = service.subscribe(Arc::new(move |_| {
                output.fetch_add(1, Ordering::SeqCst);
            }));
            let mut document = body();
            match source {
                "outage" => transport.outage.store(true, Ordering::SeqCst),
                "ineligible-rollout" => document["rollout"] = json!({"percent":0}),
                "unready-offer" => document["autoUpdateReady"] = json!(false),
                _ => {}
            }
            *base.document.lock().unwrap() = sign(document).0;
            let (status, reply) = service.handle_status();
            assert_eq!(status, 200, "{prior}/{source}");
            assert_eq!(
                reply["status"]["available"],
                matches!(source, "same-offer" | "unready-offer"),
                "{prior}/{source}"
            );
            assert_eq!(
                service.snapshot(),
                before,
                "status GET changed downloader state: {prior}/{source}"
            );
            assert_eq!(
                staged_bytes(&root),
                files,
                "status GET changed staged bytes: {prior}/{source}"
            );
            assert_eq!(
                events.load(Ordering::SeqCst),
                0,
                "status GET published downloader events: {prior}/{source}"
            );
        }
    }
}

#[test]
fn status_get_hides_signed_halt_and_applies_remote_switch_without_withdrawing_staging() {
    let root = Root::new();
    let (service, transport) = service(&root, body());
    assert!(service.check().ok);
    assert!(service.download().ok);
    service.settle();
    let before = service.snapshot();
    let files = staged_bytes(&root);
    let changes = Arc::new(AtomicUsize::new(0));
    let output = changes.clone();
    let _subscription = service.subscribe_remote_features(Arc::new(move |_| {
        output.fetch_add(1, Ordering::SeqCst);
    }));
    let mut document = body();
    document["updatesHalted"] = json!(true);
    document["remoteFeatures"] =
        json!({"computerUse":"disabled","issuedAt":"2026-10-28T11:00:00Z"});
    *transport.document.lock().unwrap() = sign(document).0;
    let (status, reply) = service.handle_status();
    assert_eq!(status, 200);
    assert_eq!(reply["status"]["available"], false);
    assert!(service.is_feature_disabled("computerUse"));
    assert_eq!(changes.load(Ordering::SeqCst), 1);
    assert_eq!(service.snapshot(), before);
    assert_eq!(staged_bytes(&root), files);
    assert!(
        !root.0.join("updates/update-publisher-halt.json").exists(),
        "original status GET does not persist downloader's publisher-halt marker"
    );
}
