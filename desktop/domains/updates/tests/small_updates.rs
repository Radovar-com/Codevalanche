//! Signed range transfers using the real service and an in-memory origin.
mod common;
use base64::{engine::general_purpose::STANDARD, Engine};
use common::{body, config, sign, Root};
use creator_native_updates::{
    HttpRequest, HttpResponse, HttpTransport, NativeUpdateService, Subscription,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256, Sha512};
use std::{
    collections::BTreeMap,
    fs,
    io::{Cursor, Read},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

const INSTALLER: &str = "https://cdn.example/Creator.exe";
const STAGED: &str = "updates/1.2.0/Creator Setup.exe";
const BASE: &str = "updates/1.0.0/Old Setup.exe";

/// Incompressible, repeatable bytes; `tests/updates/small-update-parts.test.mjs`
/// generates the same ones for the shared vector.
fn noise(seed: u32, length: usize) -> Vec<u8> {
    let mut state = seed;
    (0..length)
        .map(|_| {
            state ^= state << 13;
            state ^= state >> 17;
            state ^= state << 5;
            (state >> 24) as u8
        })
        .collect()
}
fn vector() -> Value {
    serde_json::from_str(include_str!(
        "../../../../tests/fixtures/installer-files-cut.json"
    ))
    .unwrap()
}
/// Splits `bytes` where the published vector says the rule cuts them.
fn listed(bytes: &[u8], lengths: &Value) -> Value {
    let mut at = 0;
    let parts: Vec<Value> = lengths
        .as_array()
        .unwrap()
        .iter()
        .map(|length| {
            let length = length.as_u64().unwrap() as usize;
            at += length;
            json!([
                length,
                STANDARD.encode(Sha256::digest(&bytes[at - length..at]))
            ])
        })
        .collect();
    assert_eq!(at, bytes.len());
    json!({"schema":"codevalanche.installer-files@2","parts":parts})
}

#[derive(Clone, Copy, PartialEq)]
enum Fault {
    None,
    CorruptRange,
    CutRange,
    CutOnce,
    CutThenCorrupt,
    RepeatedInterrupt,
    UnreachableOnce,
    IgnoresRange,
    OtherRange,
    Unreachable,
    Offline,
    BadLength,
    ExtraByte,
    Encoded,
}
struct Server {
    feed: Mutex<Value>,
    installer: Vec<u8>,
    fault: Fault,
    /// Byte ranges of the installer; `None` is the whole file.
    served: Mutex<Vec<Option<(usize, usize)>>>,
}
impl Server {
    fn full_downloads(&self) -> usize {
        self.served
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r.is_none())
            .count()
    }
    fn ranged_bytes(&self) -> usize {
        self.served
            .lock()
            .unwrap()
            .iter()
            .flatten()
            .map(|(a, b)| b + 1 - a)
            .sum()
    }
}
impl HttpTransport for Server {
    fn get(&self, request: HttpRequest) -> Result<HttpResponse, String> {
        let answer = |status, headers, body: Box<dyn Read + Send>| {
            Ok(HttpResponse {
                status,
                headers,
                body,
            })
        };
        if request.url.contains("feed") {
            let bytes = serde_json::to_vec(&*self.feed.lock().unwrap()).unwrap();
            return answer(200, BTreeMap::new(), Box::new(Cursor::new(bytes)));
        }
        assert_eq!(request.url, INSTALLER);
        let range = request.headers.get("Range").map(|range| {
            let (first, last) = range
                .strip_prefix("bytes=")
                .unwrap()
                .split_once('-')
                .unwrap();
            (
                first.parse::<usize>().unwrap(),
                if last.is_empty() {
                    self.installer.len() - 1
                } else {
                    last.parse::<usize>().unwrap()
                },
            )
        });
        let first_request = {
            let mut served = self.served.lock().unwrap();
            served.push(range);
            served.len() == 1
        };
        if self.fault == Fault::Offline {
            return Err("update_transport_failed".into());
        }
        let Some((first, last)) = range.filter(|_| self.fault != Fault::IgnoresRange) else {
            return answer(
                200,
                BTreeMap::new(),
                Box::new(Cursor::new(self.installer.clone())),
            );
        };
        if self.fault == Fault::Unreachable
            || (self.fault == Fault::UnreachableOnce && first_request)
        {
            return Err("update_transport_failed".into());
        }
        let mut bytes = self.installer[first..=last].to_vec();
        if self.fault == Fault::CorruptRange
            || (self.fault == Fault::CutThenCorrupt && !first_request)
        {
            bytes[0] ^= 1;
        }
        if self.fault == Fault::CutRange
            || (matches!(self.fault, Fault::CutOnce | Fault::CutThenCorrupt) && first_request)
        {
            bytes.truncate(bytes.len() / 2);
        }
        let told = first + usize::from(self.fault == Fault::OtherRange);
        let mut headers = BTreeMap::from([(
            "content-range".to_owned(),
            format!("bytes {told}-{last}/{}", self.installer.len()),
        )]);
        match self.fault {
            Fault::RepeatedInterrupt => {
                struct Interrupted(usize);
                impl Read for Interrupted {
                    fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
                        // Fail a busy loop deterministically instead of hanging the suite.
                        self.0 += 1;
                        assert!(self.0 <= 4, "unbounded Interrupted reads");
                        Err(std::io::ErrorKind::Interrupted.into())
                    }
                }
                return answer(206, headers, Box::new(Interrupted(0)));
            }
            Fault::BadLength => {
                headers.insert("content-length".into(), "1".into());
            }
            Fault::ExtraByte => bytes.push(0),
            Fault::Encoded => {
                headers.insert("content-encoding".into(), "gzip".into());
            }
            _ => {}
        }
        answer(206, headers, Box::new(Cursor::new(bytes)))
    }
}

struct Case {
    root: Root,
    server: Arc<Server>,
    service: Arc<NativeUpdateService>,
    target: Vec<u8>,
}
/// The old and the new installer share all but a stretch in the middle, which
/// also changed length: everything after it moved.
fn installers() -> (Vec<u8>, Vec<u8>, Value) {
    let vector = vector();
    let (head, tail) = (noise(1, 3_000_000), noise(2, 3_000_000));
    let old = [&head[..], &noise(3, 400_000), &tail].concat();
    let new = [&head[..], &noise(4, 500_123), &tail].concat();
    let list = listed(&new, &vector["lengths"]);
    (old, new, list)
}
fn stage_base(root: &Root, bytes: &[u8]) {
    fs::create_dir_all(root.0.join("updates/1.0.0")).unwrap();
    fs::write(root.0.join(BASE), bytes).unwrap();
    fs::write(
        root.0.join("updates/1.0.0/download.json"),
        json!({"version":"1.0.0","phase":"ready_to_install","fileName":"Old Setup.exe"})
            .to_string(),
    )
    .unwrap();
}
fn case_with(fault: Fault, enabled: bool, change: impl FnOnce(&mut Value)) -> Case {
    let root = Root::new();
    let (old, target, list) = installers();
    stage_base(&root, &old);
    let mut document = body();
    document["installer"]["sizeBytes"] = json!(target.len());
    document["installer"]["sha512"] = json!(STANDARD.encode(Sha512::digest(&target)));
    document["installerFiles"] = list;
    change(&mut document);
    let (feed, key) = sign(document);
    let server = Arc::new(Server {
        feed: Mutex::new(feed),
        installer: target.clone(),
        fault,
        served: Mutex::default(),
    });
    let mut configuration = config(&root);
    configuration.current_version = "1.0.0-stable-abcdef0".into();
    configuration.small_updates = enabled;
    let service = NativeUpdateService::new_for_test(configuration, vec![key], server.clone());
    Case {
        root,
        server,
        service,
        target,
    }
}
fn case(fault: Fault) -> Case {
    case_with(fault, true, |_| {})
}
impl Case {
    fn update(&self) {
        assert!(self.service.check().ok);
        assert!(self.service.download().ok);
        self.service.settle();
    }
    fn path(&self, relative: &str) -> PathBuf {
        self.root.0.join(relative)
    }
    /// The full installer arrived whole and verified, and nothing is left behind.
    fn assert_fell_back(&self, why: &str) {
        assert_eq!(
            self.service.snapshot()["status"],
            "ready_to_install",
            "{why}"
        );
        assert_eq!(self.server.full_downloads(), 1, "{why}");
        assert!(fs::read(self.path(STAGED)).unwrap() == self.target, "{why}");
        self.assert_no_scratch();
    }
    fn assert_no_scratch(&self) {
        let left: Vec<_> = fs::read_dir(self.path("updates/1.2.0"))
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .filter(|name| name.starts_with(".installer-files-"))
            .collect();
        assert!(left.is_empty(), "{left:?}");
    }
}

#[test]
fn only_the_changed_stretch_is_downloaded_and_the_installer_is_identical() {
    let case = case(Fault::None);
    case.update();
    assert_eq!(case.service.snapshot()["status"], "ready_to_install");
    assert!(fs::read(case.path(STAGED)).unwrap() == case.target);
    assert_eq!(case.server.full_downloads(), 0);
    let bytes = case.server.ranged_bytes();
    assert!((500_123..2_600_000).contains(&bytes), "{bytes}");
    assert_eq!(case.server.served.lock().unwrap().len(), 1);
    case.assert_no_scratch();
}

#[test]
fn off_by_default_downloads_everything_and_keeps_no_extra_installer() {
    assert!(!creator_native_updates::UpdateConfig::new(PathBuf::new(), "1.0.0").small_updates);
    let case = case_with(Fault::None, false, |_| {});
    case.update();
    case.assert_fell_back("off");
    assert!(!case.path(BASE).exists());
}

#[test]
fn the_installer_of_the_running_version_stays_for_the_next_update_and_only_that_one() {
    let case = case(Fault::None);
    fs::create_dir_all(case.path("updates/0.9.0")).unwrap();
    fs::create_dir_all(case.path("updates/1.0.0-other")).unwrap();
    assert!(case.service.check().ok);
    assert!(case.path(BASE).exists());
    assert!(!case.path("updates/0.9.0").exists());
    assert!(!case.path("updates/1.0.0-other").exists());
}

#[test]
fn a_part_list_that_is_not_the_signed_one_is_never_used() {
    // Changed after signing: the whole feed is refused and nothing is offered.
    let case = case(Fault::None);
    let other = json!([1000, STANDARD.encode([0u8; 32])]);
    case.server.feed.lock().unwrap()["installerFiles"]["parts"][0] = other;
    let answer = case.service.check();
    assert_eq!(
        answer.error.as_deref(),
        Some("update_feed_signature_invalid")
    );
    assert!(!case.service.download().ok);
    assert!(case.server.served.lock().unwrap().is_empty());
}

#[test]
fn a_signed_but_wrong_part_list_falls_back_to_the_full_installer() {
    type Change = fn(&mut Value);
    let changes: [(&str, Change); 6] = [
        ("schema", |b| {
            b["installerFiles"]["schema"] = json!("codevalanche.installer-files@1")
        }),
        ("empty", |b| b["installerFiles"]["parts"] = json!([])),
        ("total", |b| {
            b["installerFiles"]["parts"].as_array_mut().unwrap().pop();
        }),
        ("size", |b| {
            b["installerFiles"]["parts"][0][0] = json!(1u64 << 40)
        }),
        ("hash", |b| {
            b["installerFiles"]["parts"][0][1] = json!("AAAA")
        }),
        // Well formed, every part served as listed, but not this installer.
        ("order", |b| {
            b["installerFiles"]["parts"]
                .as_array_mut()
                .unwrap()
                .swap(0, 1)
        }),
    ];
    for (why, change) in changes {
        let case = case_with(Fault::None, true, change);
        case.update();
        case.assert_fell_back(why);
    }
}

#[test]
fn a_broken_transfer_falls_back_to_the_full_installer() {
    for (why, fault) in [
        ("corrupt", Fault::CorruptRange),
        ("interrupted", Fault::CutRange),
        ("corrupt after interruption", Fault::CutThenCorrupt),
        ("ranges ignored", Fault::IgnoresRange),
        ("another range", Fault::OtherRange),
        ("unreachable", Fault::Unreachable),
        ("bad length", Fault::BadLength),
        ("extra byte", Fault::ExtraByte),
        ("encoded", Fault::Encoded),
    ] {
        let case = case(fault);
        case.update();
        let served = case.server.served.lock().unwrap();
        if matches!(
            fault,
            Fault::CutRange | Fault::CutThenCorrupt | Fault::Unreachable
        ) {
            assert!(
                matches!(served.as_slice(), [Some(_), Some(_), None]),
                "{why}"
            );
        } else {
            assert!(matches!(served.as_slice(), [Some(_), None]), "{why}");
        }
        drop(served);
        assert!(case.path(BASE).is_file(), "{why}");
        case.assert_fell_back(why);
    }
}

#[test]
fn a_missing_or_foreign_base_downloads_the_full_installer() {
    type Damage = fn(&Case);
    let damages: [(&str, Damage); 4] = [
        ("missing", |c| fs::remove_file(c.path(BASE)).unwrap()),
        ("record missing", |c| {
            fs::remove_file(c.path("updates/1.0.0/download.json")).unwrap()
        }),
        ("empty", |c| fs::write(c.path(BASE), b"").unwrap()),
        ("another file", |c| {
            fs::write(c.path(BASE), noise(9, 6_000_000)).unwrap()
        }),
    ];
    for (why, damage) in damages {
        let case = case(Fault::None);
        damage(&case);
        case.update();
        case.assert_fell_back(why);
    }
}

#[test]
fn a_locally_modified_base_costs_a_few_more_bytes_and_never_reaches_the_result() {
    let case = case(Fault::None);
    let mut old = fs::read(case.path(BASE)).unwrap();
    old[1_000_000] ^= 1;
    fs::write(case.path(BASE), old).unwrap();
    case.update();
    assert_eq!(case.service.snapshot()["status"], "ready_to_install");
    assert!(fs::read(case.path(STAGED)).unwrap() == case.target);
    assert_eq!(case.server.full_downloads(), 0);
}

#[test]
fn an_older_feed_or_version_never_brings_the_app_back() {
    let case = case(Fault::None);
    assert!(case.service.check().ok);
    // Correctly signed, with a part list, but issued before the one already seen.
    let mut replayed = body();
    replayed["issuedAt"] = json!("2026-10-01T10:00:00Z");
    replayed["version"] = json!("1.1.0");
    replayed["installerFiles"] = json!({"schema":"codevalanche.installer-files@2","parts":[]});
    *case.server.feed.lock().unwrap() = sign(replayed).0;
    assert_eq!(
        case.service.check().error.as_deref(),
        Some("update_feed_invalid")
    );
    // Newer feed, older version than the running one.
    let mut older = body();
    older["issuedAt"] = json!("2026-10-29T10:00:00Z");
    older["version"] = json!("0.9.0");
    *case.server.feed.lock().unwrap() = sign(older).0;
    assert!(case.service.check().ok);
    assert_eq!(case.service.snapshot()["status"], "up-to-date");
    assert!(!case.service.download().ok);
    assert!(case.server.served.lock().unwrap().is_empty());
}

/// Runs `act` once, on the download thread, at the first progress `when` accepts.
fn at_progress(
    case: &Case,
    when: impl Fn(u64) -> bool + Send + Sync + 'static,
    act: impl Fn() + Send + Sync + 'static,
) -> Subscription {
    let acted = AtomicBool::new(false);
    case.service.subscribe(Arc::new(move |state| {
        let done = state["bytesDownloaded"].as_u64().unwrap_or(0);
        if state["status"] == "downloading"
            && done > 0
            && when(done)
            && !acted.swap(true, Ordering::SeqCst)
        {
            act();
        }
    }))
}
fn pause_at(case: &Case, when: impl Fn(u64) -> bool + Send + Sync + 'static) -> Subscription {
    let service = Arc::downgrade(&case.service);
    at_progress(case, when, move || {
        assert!(service.upgrade().unwrap().pause().ok);
    })
}

#[test]
fn pausing_a_small_update_stops_it_at_once_and_resuming_finishes_it() {
    let case = case(Fault::None);
    // The first part is copied from the base, long before the missing stretch.
    let subscription = pause_at(&case, |_| true);
    case.update();
    assert_eq!(case.service.snapshot()["status"], "paused");
    // Neither the missing stretch nor the full installer was asked for.
    assert!(case.server.served.lock().unwrap().is_empty());
    case.assert_no_scratch();
    assert!(case.path(BASE).exists());
    drop(subscription);
    assert!(case.service.download().ok);
    case.service.settle();
    assert_eq!(case.service.snapshot()["status"], "ready_to_install");
    assert!(fs::read(case.path(STAGED)).unwrap() == case.target);
    assert_eq!(case.server.full_downloads(), 0);
}

#[test]
fn pausing_at_the_last_byte_keeps_the_finished_file_and_resuming_downloads_nothing() {
    let case = case(Fault::None);
    let total = case.target.len() as u64;
    let subscription = pause_at(&case, move |done| done == total);
    case.update();
    assert_eq!(case.service.snapshot()["status"], "paused");
    assert!(!case.path(STAGED).exists());
    assert_eq!(case.server.served.lock().unwrap().len(), 1);
    assert!(case.path("updates/1.2.0/installer.rebuilt").is_file());
    assert_eq!(
        fs::metadata(case.path("updates/1.2.0/installer.part"))
            .unwrap()
            .len(),
        0
    );
    case.assert_no_scratch();
    drop(subscription);
    let recovered = case.service.recover();
    assert_eq!(recovered["status"], "paused");
    assert_ne!(recovered["downloadInterrupted"], true);
    assert!(case.service.download().ok);
    case.service.settle();
    assert_eq!(case.service.snapshot()["status"], "ready_to_install");
    assert!(fs::read(case.path(STAGED)).unwrap() == case.target);
    assert_eq!(case.server.served.lock().unwrap().len(), 1);
    assert!(!case.path("updates/1.2.0/installer.rebuilt").exists());
    assert!(!case.path("updates/1.2.0/installer.part").exists());
}

#[test]
fn restart_never_resumes_reconstructed_bytes_as_an_http_prefix() {
    for (length_delta, stopped) in [(0, false), (-1, false), (1, false), (0, true)] {
        let case = case(Fault::None);
        let local = case.path("updates/1.2.0/installer.rebuilt");
        let marker = case.path("updates/1.2.0/installer.part");
        fs::create_dir_all(local.parent().unwrap()).unwrap();
        fs::write(&marker, b"").unwrap();
        let mut bytes = case.target.clone();
        bytes[0] ^= 1;
        bytes.resize((bytes.len() as i64 + length_delta) as usize, 0);
        fs::write(&local, bytes).unwrap();
        if stopped {
            fs::write(
                case.path("updates/update-person-stop.json"),
                json!({"stop":"paused","version":"1.2.0"}).to_string(),
            )
            .unwrap();
        }
        assert!(case.service.check().ok);
        let state = case.service.snapshot();
        assert_eq!(state["status"], "paused");
        assert_eq!(state["bytesDownloaded"], 0);
        assert_eq!(state["downloadInterrupted"] == true, !stopped);
        assert!(case.server.served.lock().unwrap().is_empty());
        assert!(case.service.download().ok);
        case.service.settle();
        case.assert_fell_back("rechecking a completed local reconstruction");
        assert_eq!(*case.server.served.lock().unwrap(), vec![None]);
        assert!(!local.exists() && !marker.exists());
    }
}

#[test]
fn local_damage_during_the_final_disk_check_restarts_with_one_whole_request() {
    let case = case(Fault::None);
    let local = case.path("updates/1.2.0/installer.rebuilt");
    let changed = AtomicBool::new(false);
    let _subscription = case.service.subscribe(Arc::new(move |state| {
        if state["status"] == "verifying" && !changed.swap(true, Ordering::SeqCst) {
            assert!(local.is_file());
            fs::write(&local, b"truncated").unwrap();
        }
    }));
    case.update();
    case.assert_fell_back("final local disk check");
    assert!(matches!(
        case.server.served.lock().unwrap().as_slice(),
        [Some(_), None]
    ));
    assert!(!case.path("updates/1.2.0/installer.rebuilt").exists());
}

#[test]
fn a_retained_reconstruction_never_supersedes_an_ordinary_http_prefix() {
    let case = case(Fault::None);
    let local = case.path("updates/1.2.0/installer.rebuilt");
    fs::create_dir_all(local.parent().unwrap()).unwrap();
    fs::write(&local, &case.target).unwrap();
    fs::write(
        case.path("updates/1.2.0/installer.part"),
        &case.target[..123],
    )
    .unwrap();
    case.update();
    assert_eq!(case.service.snapshot()["status"], "ready_to_install");
    assert_eq!(
        *case.server.served.lock().unwrap(),
        vec![Some((123, case.target.len() - 1))]
    );
    assert!(fs::read(case.path(STAGED)).unwrap() == case.target);
    assert!(!local.exists());
}

#[test]
fn opting_out_before_restart_does_not_use_a_retained_reconstruction() {
    let case = case_with(Fault::None, false, |_| {});
    let local = case.path("updates/1.2.0/installer.rebuilt");
    fs::create_dir_all(local.parent().unwrap()).unwrap();
    fs::write(&local, &case.target).unwrap();
    fs::write(case.path("updates/1.2.0/installer.part"), b"").unwrap();
    case.update();
    case.assert_fell_back("disabled before restart");
    assert_eq!(*case.server.served.lock().unwrap(), vec![None]);
}

#[test]
fn ordinary_complete_corrupt_http_file_still_requires_recovery() {
    let case = case(Fault::None);
    let path = case.path("updates/1.2.0/installer.part");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let mut bytes = case.target.clone();
    bytes[0] ^= 1;
    fs::write(path, bytes).unwrap();
    assert!(case.service.check().ok);
    let state = case.service.snapshot();
    assert_eq!(state["status"], "recovery-required");
    assert_eq!(state["failureCode"], "update_checksum_mismatch");
    assert!(!case.service.download().ok);
    assert!(case.server.served.lock().unwrap().is_empty());
    assert!(!case.path(STAGED).exists());
}

#[test]
fn cancelling_a_small_update_stops_it_at_once_and_it_can_be_downloaded_again() {
    let case = case(Fault::None);
    let (started, moving) = std::sync::mpsc::channel();
    // Holds the transfer still until the person's Cancel is on record, so the
    // result does not depend on which thread is faster.
    let record = case.path("updates/update-person-stop.json");
    let subscription = at_progress(
        &case,
        |_| true,
        move || {
            started.send(()).unwrap();
            // Cancel reports nothing until the transfer has stopped, so its
            // record on disk is the only sign that it was heard.
            let (_open, next_look) = std::sync::mpsc::channel::<()>();
            for _ in 0..1000 {
                if record.exists() {
                    return;
                }
                let _ = next_look.recv_timeout(Duration::from_millis(10));
            }
        },
    );
    assert!(case.service.check().ok);
    assert!(case.service.download().ok);
    moving.recv_timeout(Duration::from_secs(30)).unwrap();
    assert!(case.service.cancel().ok);
    assert_eq!(case.service.snapshot()["status"], "available");
    assert!(case.server.served.lock().unwrap().is_empty());
    assert!(!case.path("updates/1.2.0").exists());
    assert!(case.path(BASE).exists());
    drop(subscription);
    assert!(case.service.download().ok);
    case.service.settle();
    assert_eq!(case.service.snapshot()["status"], "ready_to_install");
    assert!(fs::read(case.path(STAGED)).unwrap() == case.target);
    assert_eq!(case.server.full_downloads(), 0);
}

#[test]
fn drafts_conversations_and_settings_beside_the_staging_folder_stay_untouched() {
    let case = case(Fault::None);
    let files = [
        "settings.json",
        "conversations/a.json",
        "drafts/b.json",
        "auth/c",
    ];
    for file in files {
        fs::create_dir_all(case.path(file).parent().unwrap()).unwrap();
        fs::write(case.path(file), file).unwrap();
    }
    case.update();
    for file in files {
        assert_eq!(fs::read_to_string(case.path(file)).unwrap(), file);
    }
    let mut entries: Vec<_> = fs::read_dir(&case.root.0)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    entries.sort();
    assert_eq!(
        entries,
        [
            "auth",
            "conversations",
            "drafts",
            "settings.json",
            "updates"
        ]
    );
}

#[test]
fn v2_a_single_interruption_retries_only_the_missing_range() {
    for fault in [Fault::CutOnce, Fault::UnreachableOnce] {
        let case = case(fault);
        let marker = case.path("updates/1.2.0/.installer-files-v2/retry");
        let recorded = Arc::new(AtomicBool::new(false));
        let seen = recorded.clone();
        let _subscription = at_progress(
            &case,
            move |_| marker.is_dir(),
            move || seen.store(true, Ordering::SeqCst),
        );
        case.update();
        assert!(recorded.load(Ordering::SeqCst));
        let served = case.server.served.lock().unwrap();
        let [Some((start, end)), Some((again, last))] = served.as_slice() else {
            panic!("expected two ranges and no full transfer: {served:?}");
        };
        assert_eq!(last, end);
        let received = if fault == Fault::CutOnce {
            (*end + 1 - *start) / 2
        } else {
            0
        };
        assert_eq!(*again, *start + received);
        assert_eq!(case.service.snapshot()["status"], "ready_to_install");
        assert!(fs::read(case.path(STAGED)).unwrap() == case.target);
        assert!(case.path(BASE).is_file());
        case.assert_no_scratch();
    }
}

#[test]
fn v2_a_reader_returning_interrupted_forever_exhausts_the_same_retry() {
    let case = case(Fault::RepeatedInterrupt);
    case.update();
    assert!(matches!(
        case.server.served.lock().unwrap().as_slice(),
        [Some(_), Some(_), None]
    ));
    case.assert_fell_back("repeated Interrupted without progress");
}

#[test]
fn v2_crash_during_retry_cleanup_cannot_rearm_the_retry() {
    let case = case(Fault::None);
    let scratch = case.path("updates/1.2.0/.installer-files-v2");
    fs::create_dir_all(&scratch).unwrap();
    // Both assembled and retry were removed, but their parent survived.
    fs::write(case.path("updates/1.2.0/installer.part"), b"").unwrap();
    case.update();
    assert_eq!(*case.server.served.lock().unwrap(), vec![None]);
    case.assert_fell_back("interrupted cleanup");
}

#[test]
fn v2_empty_http_prefix_after_fallback_stays_on_http() {
    let case = case(Fault::None);
    let file = case.path("updates/1.2.0/installer.part");
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(file, b"").unwrap();
    case.update();
    assert_eq!(*case.server.served.lock().unwrap(), vec![None]);
    case.assert_fell_back("HTTP transfer had already started");
}

#[test]
fn v2_only_one_small_retry_survives_a_restart() {
    for (spent, fault) in [
        (false, Fault::None),
        (false, Fault::CutRange),
        (true, Fault::None),
    ] {
        let case = case(fault);
        let scratch = case.path("updates/1.2.0/.installer-files-v2");
        fs::create_dir_all(&scratch).unwrap();
        fs::write(scratch.join("assembled"), b"untrusted bytes").unwrap();
        fs::write(case.path("updates/1.2.0/installer.part"), b"").unwrap();
        if spent {
            fs::create_dir(scratch.join("retry")).unwrap();
        }
        assert!(case.service.check().ok);
        assert_eq!(case.service.snapshot()["downloadInterrupted"], true);
        assert!(case.service.download().ok);
        case.service.settle();
        let served = case.server.served.lock().unwrap();
        if spent {
            assert_eq!(served.as_slice(), &[None]);
        } else if fault == Fault::CutRange {
            assert!(matches!(served.as_slice(), [Some(_), None]));
        } else {
            assert!(matches!(served.as_slice(), [Some(_)]));
        }
        assert_eq!(case.service.snapshot()["status"], "ready_to_install");
        assert!(fs::read(case.path(STAGED)).unwrap() == case.target);
        case.assert_no_scratch();
    }
}

#[test]
fn interrupted_assembly_is_discarded_before_one_full_download() {
    for base_present in [true, false] {
        let case = case(Fault::None);
        let scratch = case.path("updates/1.2.0/.installer-files-v2");
        fs::create_dir_all(&scratch).unwrap();
        fs::write(scratch.join("assembled"), &case.target[..700_000]).unwrap();
        if !base_present {
            fs::remove_file(case.path(BASE)).unwrap();
        }
        case.update();
        assert_eq!(*case.server.served.lock().unwrap(), vec![None]);
        case.assert_fell_back("prior process exited");
    }
}

#[test]
fn unexpected_scratch_contents_are_never_removed_recursively() {
    let case = case(Fault::None);
    let scratch = case.path("updates/1.2.0/.installer-files-v2");
    fs::create_dir_all(&scratch).unwrap();
    fs::write(scratch.join("unrelated"), b"keep").unwrap();
    case.update();
    assert_eq!(*case.server.served.lock().unwrap(), vec![None]);
    assert_eq!(case.service.snapshot()["status"], "ready_to_install");
    assert_eq!(fs::read(scratch.join("unrelated")).unwrap(), b"keep");
}

#[test]
fn offline_during_both_attempts_does_not_report_discarded_bytes() {
    let case = case(Fault::Offline);
    case.update();
    assert!(matches!(
        case.server.served.lock().unwrap().as_slice(),
        [Some(_), Some(_), None]
    ));
    assert_eq!(case.service.snapshot()["status"], "failed");
    assert_eq!(case.service.snapshot()["bytesDownloaded"], 0);
    assert!(!case.path(STAGED).exists());
    case.assert_no_scratch();
}

#[test]
fn the_partial_is_a_zero_byte_pause_marker_until_assembly_finishes() {
    let case = case(Fault::None);
    let partial = case.path("updates/1.2.0/installer.part");
    let marked = Arc::new(AtomicBool::new(false));
    let observed = marked.clone();
    let _subscription = at_progress(
        &case,
        |_| true,
        move || {
            observed.store(
                fs::metadata(&partial).is_ok_and(|m| m.len() == 0),
                Ordering::SeqCst,
            );
        },
    );
    case.update();
    assert!(marked.load(Ordering::SeqCst));
    assert_eq!(case.server.full_downloads(), 0);
    assert!(!case.path("updates/1.2.0/installer.part").exists());
}

#[test]
fn restart_after_recorded_pause_does_not_authorize_automatic_resume() {
    let case = case(Fault::None);
    let scratch = case.path("updates/1.2.0/.installer-files-v2");
    fs::create_dir_all(&scratch).unwrap();
    fs::write(scratch.join("assembled"), &case.target[..700_000]).unwrap();
    fs::write(case.path("updates/1.2.0/installer.part"), b"").unwrap();
    fs::write(
        case.path("updates/update-person-stop.json"),
        json!({"stop":"paused","version":"1.2.0"}).to_string(),
    )
    .unwrap();
    assert!(case.service.check().ok);
    let state = case.service.snapshot();
    assert_eq!(state["status"], "paused");
    assert_ne!(state["downloadInterrupted"], true);
    assert!(case.server.served.lock().unwrap().is_empty());
    assert!(case.service.download().ok);
    case.service.settle();
    case.assert_fell_back("manual resume after interruption");
}

#[test]
fn existing_whole_file_prefix_is_resumed_once_instead_of_reconstructed() {
    let case = case(Fault::None);
    let at = 180_123;
    fs::create_dir_all(case.path("updates/1.2.0")).unwrap();
    fs::write(
        case.path("updates/1.2.0/installer.part"),
        &case.target[..at],
    )
    .unwrap();
    case.update();
    assert_eq!(case.service.snapshot()["status"], "ready_to_install");
    assert_eq!(
        *case.server.served.lock().unwrap(),
        vec![Some((at, case.target.len() - 1))]
    );
    assert!(fs::read(case.path(STAGED)).unwrap() == case.target);
    case.assert_no_scratch();
}

#[test]
fn a_wrong_signed_whole_hash_refuses_both_paths_without_publishing_ready() {
    let case = case_with(Fault::None, true, |offer| {
        offer["installer"]["sha512"] = json!(STANDARD.encode([0u8; 64]));
    });
    case.update();
    assert!(matches!(
        case.server.served.lock().unwrap().as_slice(),
        [Some(_), None]
    ));
    assert_eq!(
        case.service.snapshot()["failureCode"],
        "update_checksum_mismatch"
    );
    assert_eq!(case.service.snapshot()["status"], "recovery-required");
    assert!(!case.path(STAGED).exists());
    assert!(!case.path("updates/1.2.0/download.json").exists());
    case.assert_no_scratch();
}

#[test]
fn a_publisher_halt_blocks_ranges_and_unhalting_sweeps_the_old_base() {
    let case = case_with(Fault::None, true, |offer| {
        offer["updatesHalted"] = json!(true);
    });
    assert_eq!(
        case.service.check().error.as_deref(),
        Some("update_halted_by_publisher")
    );
    assert!(!case.service.download().ok);
    assert!(case.server.served.lock().unwrap().is_empty());
    let mut resumed = case.server.feed.lock().unwrap().clone();
    resumed.as_object_mut().unwrap().remove("feedSignature");
    resumed.as_object_mut().unwrap().remove("updatesHalted");
    resumed["issuedAt"] = json!("2026-10-29T10:00:00Z");
    *case.server.feed.lock().unwrap() = sign(resumed).0;
    case.update();
    assert!(!case.path(BASE).exists());
    case.assert_fell_back("after publisher halt");
}
