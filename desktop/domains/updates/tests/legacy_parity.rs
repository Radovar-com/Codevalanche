//! What the retired TypeScript update service proved and no other Rust test
//! asked for: refusals, obstructions on disk, the publisher's halt and the
//! repeated check of an update that is already waiting for the close.
mod common;
use base64::{engine::general_purpose::STANDARD, Engine};
use common::{body, config, sign, Root, PAYLOAD};
use creator_native_updates::{
    HttpRequest, HttpResponse, HttpTransport, InstallerFilesConfig, NativeUpdateService, UpdateConfig,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256, Sha512};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    io::{self, Cursor, Read},
    path::{Path, PathBuf},
    sync::{mpsc, Arc, Mutex},
    time::{Duration, Instant},
};

const INSTALLER: &str = "Creator Setup.exe";
type Hook = Box<dyn FnOnce() + Send>;

enum Feed {
    Signed(Value),
    Status(u16),
    Offline,
}

/// Answers from memory and lets a test act at an exact moment of the transfer.
struct Publisher {
    feed: Mutex<Feed>,
    installer: Mutex<Vec<u8>>,
    parts: HashMap<String, Vec<u8>>,
    asked: Mutex<Vec<HttpRequest>>,
    on_feed: Mutex<Option<Hook>>,
    on_installer: Mutex<Option<Hook>>,
    /// Every byte was handed over, nothing was checked or put in place yet.
    after_last_byte: Mutex<Option<Hook>>,
}
struct AtEnd(Option<Hook>);
impl Read for AtEnd {
    fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
        if let Some(hook) = self.0.take() {
            hook();
        }
        Ok(0)
    }
}
impl Publisher {
    fn new(feed: Feed, installer: &[u8]) -> Self {
        Self {
            feed: Mutex::new(feed),
            installer: Mutex::new(installer.to_vec()),
            parts: HashMap::new(),
            asked: Mutex::default(),
            on_feed: Mutex::default(),
            on_installer: Mutex::default(),
            after_last_byte: Mutex::default(),
        }
    }
    fn publish(&self, body: Value) {
        *self.feed.lock().unwrap() = Feed::Signed(sign(body).0);
    }
    fn answer(&self, feed: Feed) {
        *self.feed.lock().unwrap() = feed;
    }
    fn count(&self, wanted: impl Fn(&str) -> bool) -> usize {
        self.asked.lock().unwrap().iter().filter(|request| wanted(&request.url)).count()
    }
    fn feed_reads(&self) -> usize {
        self.count(|url| url.contains("feed"))
    }
    fn installer_reads(&self) -> usize {
        self.count(|url| url == "https://cdn.example/Creator.exe")
    }
}
impl HttpTransport for Publisher {
    fn get(&self, request: HttpRequest) -> Result<HttpResponse, String> {
        self.asked.lock().unwrap().push(request.clone());
        let run = |hook: &Mutex<Option<Hook>>| {
            let hook = hook.lock().unwrap().take();
            if let Some(hook) = hook {
                hook();
            }
        };
        let answer = |status: u16, bytes: Vec<u8>, end: Option<Hook>| HttpResponse {
            status,
            headers: BTreeMap::from([
                ("content-length".into(), bytes.len().to_string()),
                ("etag".into(), "\"release-1\"".into()),
            ]),
            body: Box::new(Cursor::new(bytes).chain(AtEnd(end))),
        };
        if request.url.contains("feed") {
            run(&self.on_feed);
            return match &*self.feed.lock().unwrap() {
                Feed::Signed(document) => Ok(answer(200, serde_json::to_vec(document).unwrap(), None)),
                Feed::Status(status) => Ok(answer(*status, b"no feed".to_vec(), None)),
                Feed::Offline => Err("offline".into()),
            };
        }
        if let Some(hash) = request.url.split(".chunks/").nth(1) {
            return Ok(answer(200, self.parts.get(hash).ok_or("missing part")?.clone(), None));
        }
        run(&self.on_installer);
        let bytes = self.installer.lock().unwrap().clone();
        let end = self.after_last_byte.lock().unwrap().take();
        let from = request
            .headers
            .get("Range")
            .and_then(|range| range.strip_prefix("bytes=")?.strip_suffix('-')?.parse::<usize>().ok());
        let Some(from) = from else {
            return Ok(answer(200, bytes, end));
        };
        let mut response = answer(206, bytes[from..].to_vec(), end);
        let range = format!("bytes {from}-{}/{}", bytes.len() - 1, bytes.len());
        response.headers.insert("content-range".into(), range);
        Ok(response)
    }
}

struct Case {
    root: Root,
    publisher: Arc<Publisher>,
    service: Arc<NativeUpdateService>,
}
impl Case {
    fn new(body: Value) -> Self {
        Self::with(body, |_| {})
    }
    fn with(body: Value, change: impl FnOnce(&mut UpdateConfig)) -> Self {
        let root = Root::new();
        let publisher = Arc::new(Publisher::new(Feed::Signed(sign(body).0), PAYLOAD));
        Self::start(root, publisher, change)
    }
    fn start(root: Root, publisher: Arc<Publisher>, change: impl FnOnce(&mut UpdateConfig)) -> Self {
        let mut configuration = config(&root);
        change(&mut configuration);
        let service = NativeUpdateService::new_for_test(configuration, vec![key()], publisher.clone());
        Self { root, publisher, service }
    }
    /// The application was closed and opened again: only the disk is left.
    fn restarted(self) -> Self {
        let Self { root, publisher, service } = self;
        drop(service);
        Self::start(root, publisher, |_| {})
    }
    fn staging(&self, relative: &str) -> PathBuf {
        self.root.0.join("updates").join(relative)
    }
    fn staged(&self, name: &str) -> PathBuf {
        self.staging("1.2.0").join(name)
    }
    fn state(&self, field: &str) -> Value {
        self.service.snapshot()[field].clone()
    }
    fn refused_check(&self) -> String {
        self.service.check().error.expect("the check is refused")
    }
    fn ready(self) -> Self {
        assert!(self.service.check().ok);
        self.download();
        assert_eq!(self.state("status"), "ready_to_install", "{}", self.service.snapshot());
        self
    }
    fn download(&self) {
        let answer = self.service.download();
        assert!(answer.ok, "{:?}", answer.error);
        self.service.settle();
    }
    fn halt(&self) {
        let mut halted = body();
        halted["updatesHalted"] = json!(true);
        self.publisher.publish(halted);
    }
}
fn key() -> String {
    sign(json!({})).1
}
fn newer(version: &str) -> Value {
    let mut document = body();
    document["version"] = json!(version);
    document["issuedAt"] = json!("2026-10-29T10:00:00Z");
    document
}
fn names(directory: &Path) -> Vec<String> {
    let mut names: Vec<_> = fs::read_dir(directory)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    names.sort();
    names
}
fn json_file(path: PathBuf) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}
const HALT: &str = "update-publisher-halt.json";

// Checks and what they offer.

#[test]
fn two_checks_at_once_read_the_feed_once_and_the_second_is_refused() {
    let case = Case::new(body());
    let (entered_tx, entered) = mpsc::channel();
    let (release, release_rx) = mpsc::channel::<()>();
    *case.publisher.on_feed.lock().unwrap() = Some(Box::new(move || {
        entered_tx.send(()).unwrap();
        release_rx.recv_timeout(Duration::from_secs(10)).unwrap();
    }));
    let first = std::thread::spawn({
        let service = case.service.clone();
        move || service.check()
    });
    entered.recv_timeout(Duration::from_secs(10)).unwrap();
    assert_eq!(case.refused_check(), "update_operation_in_progress");
    release.send(()).unwrap();
    assert!(first.join().unwrap().ok);
    assert_eq!(case.publisher.feed_reads(), 1);
    assert_eq!(case.state("latestVersion"), "1.2.0");
}

#[test]
fn nothing_published_yet_is_calm_and_the_next_check_finds_and_downloads_the_release() {
    let case = Case::new(body());
    case.publisher.answer(Feed::Status(404));
    assert!(case.service.check().ok);
    assert_eq!(case.state("status"), "up-to-date");
    assert_eq!(case.state("failureCode"), "update_feed_not_published");
    assert_eq!(case.state("latestVersion"), "1.0.0");
    assert_eq!(case.service.download().error.as_deref(), Some("no_update_candidate"));

    case.publisher.publish(body());
    assert!(case.service.check().ok);
    assert_eq!(case.state("status"), "available");
    assert_eq!(case.state("failureCode"), "");
    assert_eq!(case.state("totalBytes"), PAYLOAD.len());
    assert_eq!(case.publisher.feed_reads(), 2, "one read for each check");
    case.download();
    assert_eq!(case.state("status"), "ready_to_install");
    assert_eq!(fs::read(case.staged(INSTALLER)).unwrap(), PAYLOAD);
}

#[test]
fn a_server_error_or_a_lost_connection_is_a_failed_check() {
    for answer in [Feed::Status(500), Feed::Status(403), Feed::Offline] {
        let case = Case::new(body());
        case.publisher.answer(answer);
        assert_eq!(case.refused_check(), "update_feed_unreachable");
        assert_eq!(case.state("status"), "failed");
        assert_eq!(case.state("failureCode"), "update_feed_unreachable");
    }
}

#[test]
fn a_release_that_is_not_newer_offers_nothing() {
    for version in ["1.0.0", "0.9.0"] {
        let case = Case::new(newer(version));
        assert!(case.service.check().ok);
        assert_eq!(case.state("status"), "up-to-date", "{version}");
        assert_eq!(case.service.download().error.as_deref(), Some("no_update_candidate"));
        assert_eq!(case.publisher.installer_reads(), 0);
    }
}

#[test]
fn a_wrong_commit_signer_or_channel_is_refused_before_any_download() {
    let pins = |subject: &str| json!({"subjectSha256":subject.repeat(64),"thumbprintSha256":"b".repeat(64)});
    let mut commit = body();
    commit["commit"] = json!("not-a-git-commit");
    let mut signed = body();
    signed["signerSubjectSha256"] = json!("c".repeat(64));
    signed["signerThumbprintSha256"] = json!("b".repeat(64));
    let cases = [
        ("commit", commit, None, "stable", "update_feed_invalid"),
        ("other signer", signed, Some(pins("a")), "stable", "update_signer_identity_mismatch"),
        ("no signer in the feed", body(), Some(pins("a")), "stable", "update_signer_identity_mismatch"),
        ("malformed pins", body(), Some(pins("A")), "stable", "update_publisher_pins_invalid"),
        ("pins missing", body(), None, "beta", "update_publisher_pins_required"),
        ("unknown channel", body(), None, "nightly", "update_delivery_not_configured"),
    ];
    for (why, document, signer_pins, channel, code) in cases {
        let case = Case::with(document, |configuration| {
            let feed = configuration.feed.as_mut().unwrap();
            feed.signer_pins = signer_pins;
            feed.channel = channel.into();
        });
        assert_eq!(case.refused_check(), code, "{why}");
        assert_eq!(case.service.download().error.as_deref(), Some("no_update_candidate"), "{why}");
        assert_eq!(case.publisher.installer_reads(), 0, "{why}");
    }
}

#[test]
fn an_up_to_date_check_removes_every_staged_version_and_keeps_the_audit_files() {
    let case = Case::new(newer("1.0.0"));
    for version in ["0.9.0", "1.0.0", "1.1.0"] {
        fs::create_dir_all(case.staging(version)).unwrap();
        fs::write(case.staging(version).join(INSTALLER), PAYLOAD).unwrap();
    }
    fs::write(case.staging("update-audit.jsonl"), b"{}\n").unwrap();
    assert!(case.service.check().ok);
    let left = names(&case.staging(""));
    assert!(left.iter().all(|name| case.staging(name).is_file()), "{left:?}");
    assert_eq!(fs::read(case.staging("update-audit.jsonl")).unwrap(), b"{}\n");
}

// The transfer and what is left on disk.

#[test]
fn the_record_beside_the_installer_keeps_the_identity_of_the_signed_release() {
    let pins = json!({"subjectSha256":"a".repeat(64),"thumbprintSha256":"b".repeat(64)});
    let mut document = body();
    document["signerSubjectSha256"] = pins["subjectSha256"].clone();
    document["signerThumbprintSha256"] = pins["thumbprintSha256"].clone();
    document["rolloutStage"] = json!("canary");
    let case = Case::with(document, |configuration| {
        let feed = configuration.feed.as_mut().unwrap();
        feed.signer_pins = Some(pins.clone());
        feed.cohort = "canary".into();
    })
    .ready();
    let record = json_file(case.staged("download.json"));
    for (field, expected) in [
        ("version", json!("1.2.0")),
        ("channel", json!("stable")),
        ("commit", json!("a".repeat(40))),
        ("fromVersion", json!("1.0.0")),
        ("rolloutStage", json!("canary")),
        ("signerPins", pins),
        ("artifactUrl", json!("https://cdn.example/Creator.exe")),
        ("fileName", json!(INSTALLER)),
        ("sha512", body()["installer"]["sha512"].clone()),
        ("etag", json!("\"release-1\"")),
        ("failure", Value::Null),
    ] {
        assert_eq!(record[field], expected, "{field}");
    }
    assert_eq!(record["phase"], case.state("status"), "one word for a finished download");
}

#[test]
fn a_record_that_cannot_be_saved_keeps_the_checked_installer_for_the_next_start() {
    let case = Case::new(body());
    assert!(case.service.check().ok);
    let obstruction = case.staged("download.json");
    *case.publisher.after_last_byte.lock().unwrap() = Some(Box::new({
        let obstruction = obstruction.clone();
        move || fs::create_dir(obstruction).unwrap()
    }));
    case.download();
    assert_eq!(case.state("status"), "recovery-required");
    assert_eq!(case.state("failureCode"), "update_metadata_persist_failed");
    assert_eq!(case.service.download().error.as_deref(), Some("update_staging_requires_clear"));
    assert_eq!(names(&case.staging("1.2.0")), [INSTALLER, "download.json"], "no temporary file is left");

    fs::remove_dir(obstruction).unwrap();
    let case = case.restarted();
    assert!(case.service.check().ok);
    assert_eq!(case.state("status"), "ready_to_install");
    assert_eq!(case.publisher.installer_reads(), 1, "the kept bytes are enough");
    let record = json_file(case.staged("download.json"));
    assert_eq!(record["phase"], "ready_to_install");
    assert_eq!(record["commit"], "a".repeat(40));
}

#[test]
fn an_installer_that_cannot_be_put_in_place_stays_a_partial_without_a_ready_record() {
    let case = Case::new(body());
    assert!(case.service.check().ok);
    let obstruction = case.staged(INSTALLER);
    *case.publisher.after_last_byte.lock().unwrap() = Some(Box::new({
        let obstruction = obstruction.clone();
        move || fs::create_dir(obstruction).unwrap()
    }));
    case.download();
    assert_eq!(case.state("status"), "recovery-required");
    assert_eq!(case.state("failureCode"), "update_installer_promotion_failed");
    assert_eq!(fs::read(case.staged("installer.part")).unwrap(), PAYLOAD);
    assert!(!case.staged("download.json").exists());

    fs::remove_dir(obstruction).unwrap();
    let case = case.restarted();
    assert!(case.service.check().ok);
    assert_eq!(case.state("status"), "ready_to_install");
    assert_eq!(names(&case.staging("1.2.0")), [INSTALLER, "download.json"]);
    assert_eq!(fs::read(case.staged(INSTALLER)).unwrap(), PAYLOAD);
}

#[test]
fn a_checked_installer_already_in_place_is_never_overwritten_and_wins_over_a_second_copy() {
    let case = Case::new(body());
    assert!(case.service.check().ok);
    fs::create_dir_all(case.staging("1.2.0")).unwrap();
    fs::write(case.staged(INSTALLER), PAYLOAD).unwrap();
    // Unlike the retired service, a second transfer does not even start.
    case.download();
    assert_eq!(case.state("failureCode"), "update_installer_promotion_collision");
    assert_eq!(case.publisher.installer_reads(), 0);

    fs::write(case.staged("installer.part"), PAYLOAD).unwrap();
    assert!(case.service.check().ok);
    assert_eq!(case.state("status"), "ready_to_install");
    assert_eq!(names(&case.staging("1.2.0")), [INSTALLER, "download.json"]);
    assert_eq!(fs::read(case.staged(INSTALLER)).unwrap(), PAYLOAD);
}

#[test]
fn a_failed_cleanup_is_reported_and_works_once_the_obstruction_is_gone() {
    let case = Case::new(body()).ready();
    // A second name for the same bytes: they are not only ours to delete.
    let second = case.root.0.join("second-name.exe");
    fs::hard_link(case.staged(INSTALLER), &second).unwrap();
    assert_eq!(case.service.clear().error.as_deref(), Some("update_clear_failed"));
    assert_eq!(case.state("status"), "recovery-required");
    assert_eq!(case.state("failureCode"), "update_clear_failed");
    assert_eq!(fs::read(&second).unwrap(), PAYLOAD);

    fs::remove_file(&second).unwrap();
    assert!(case.service.clear().ok);
    assert_eq!(case.state("status"), "available");
    assert!(!case.staging("1.2.0").exists());
}

#[test]
fn cancelling_while_the_download_is_being_checked_leaves_nothing_ready() {
    let case = Case::new(body());
    assert!(case.service.check().ok);
    let (cancelled_tx, cancelled) = mpsc::channel();
    let record = case.staging("update-person-stop.json");
    let weak = Arc::downgrade(&case.service);
    let started = Mutex::new(false);
    let ready = Arc::new(Mutex::new(false));
    let output = ready.clone();
    let _subscription = case.service.subscribe(Arc::new(move |state| {
        *output.lock().unwrap() |= state["status"] == "ready_to_install";
        if state["status"] != "verifying" || std::mem::replace(&mut *started.lock().unwrap(), true) {
            return;
        }
        let service = weak.upgrade().unwrap();
        let answer = cancelled_tx.clone();
        std::thread::spawn(move || answer.send(service.cancel()).unwrap());
        // The check goes on only after the cancel was taken into account.
        let deadline = Instant::now() + Duration::from_secs(10);
        while !record.exists() {
            assert!(Instant::now() < deadline, "the cancel never registered");
            std::thread::yield_now();
        }
    }));
    case.download();
    let answer = cancelled.recv_timeout(Duration::from_secs(10)).unwrap();
    assert!(answer.ok, "{:?}", answer.error);
    assert!(!*ready.lock().unwrap(), "a cancelled download was offered for installing");
    assert_eq!(case.state("status"), "available");
    assert_eq!(case.state("bytesDownloaded"), 0);
    assert!(!case.staging("1.2.0").exists());
}

#[test]
fn a_pause_while_the_connection_opens_reads_no_byte() {
    let case = Case::new(body());
    assert!(case.service.check().ok);
    let weak = Arc::downgrade(&case.service);
    *case.publisher.on_installer.lock().unwrap() =
        Some(Box::new(move || assert!(weak.upgrade().unwrap().pause().ok)));
    let read = Arc::new(Mutex::new(false));
    let output = read.clone();
    *case.publisher.after_last_byte.lock().unwrap() = Some(Box::new(move || *output.lock().unwrap() = true));
    case.download();
    assert_eq!(case.state("status"), "paused");
    assert_eq!(fs::read(case.staged("installer.part")).unwrap(), b"");
    assert!(!*read.lock().unwrap());
}

// An update that waits for the close of the application.

#[test]
fn a_repeated_check_never_takes_a_ready_update_off_the_screen() {
    let case = Case::new(body()).ready();
    let seen = Arc::new(Mutex::new(vec![]));
    let output = seen.clone();
    let _subscription = case
        .service
        .subscribe(Arc::new(move |state| output.lock().unwrap().push(state["status"].clone())));
    assert!(case.service.check().ok);
    case.publisher.answer(Feed::Offline);
    assert_eq!(case.refused_check(), "update_feed_unreachable");
    case.publisher.answer(Feed::Status(404));
    assert_eq!(case.refused_check(), "update_feed_not_published");
    assert!(seen.lock().unwrap().iter().all(|status| status == "ready_to_install"), "{seen:?}");
    assert_eq!(case.service.recover()["status"], "ready_to_install");
    assert_eq!(json_file(case.staged("download.json"))["phase"], "ready_to_install");
    assert_eq!(case.publisher.installer_reads(), 1);

    // Only the publisher's halt withdraws it, and recovery does not undo that.
    case.halt();
    assert_eq!(case.refused_check(), "update_halted_by_publisher");
    assert_eq!(case.service.recover()["status"], "failed");
    assert_eq!(case.state("failureCode"), "update_halted_by_publisher");
    assert_eq!(case.service.download().error.as_deref(), Some("no_update_candidate"));
}

#[test]
fn a_ready_installer_is_checked_again_when_its_signed_hash_changes() {
    let case = Case::new(body()).ready();
    let mut changed = body();
    changed["installer"]["sha512"] = json!(STANDARD.encode(Sha512::digest(b"other bytes")));
    case.publisher.publish(changed);
    assert!(case.service.check().ok);
    assert_eq!(case.state("status"), "recovery-required");
    assert_eq!(case.state("failureCode"), "update_checksum_mismatch");
}

#[test]
fn a_newer_release_replaces_the_one_that_was_ready() {
    let case = Case::new(body()).ready();
    case.publisher.publish(newer("1.3.0"));
    assert!(case.service.check().ok);
    assert_eq!(case.state("status"), "available");
    assert_eq!(case.state("latestVersion"), "1.3.0");
    assert!(!case.staging("1.2.0").exists());
}

#[test]
fn a_required_update_and_the_restart_policy_last_only_as_long_as_the_feed_says_so() {
    let mut document = body();
    document["minimumVersion"] = json!("1.1.0");
    document["remoteFeatures"] = json!({"installOnClose":"disabled","issuedAt":"2026-10-28T11:00:00Z"});
    let case = Case::new(document).ready();
    assert_eq!(case.state("updateRequired"), true);
    assert_eq!(case.state("restartPolicy"), "when-idle");
    let mut enabled = body();
    enabled["remoteFeatures"] = json!({"installOnClose":"enabled","issuedAt":"2026-10-28T12:00:00Z"});
    case.publisher.publish(enabled);
    assert!(case.service.check().ok);
    let state = case.service.snapshot();
    assert_eq!(state["status"], "ready_to_install");
    assert!(state.get("updateRequired").is_none() && state.get("restartPolicy").is_none(), "{state}");
}

// The publisher's halt.

#[test]
fn a_halt_is_on_disk_before_anyone_is_told() {
    let case = Case::new(body());
    case.halt();
    let marker = case.staging(HALT);
    let seen = Arc::new(Mutex::new(vec![]));
    let output = seen.clone();
    let _subscription = case.service.subscribe(Arc::new(move |state| {
        if state["failureCode"] == "update_halted_by_publisher" {
            output.lock().unwrap().push(marker.exists());
        }
    }));
    assert_eq!(case.refused_check(), "update_halted_by_publisher");
    assert_eq!(*seen.lock().unwrap(), [true]);
    assert_eq!(json_file(case.staging(HALT)), json!({"reason":"update_halted_by_publisher"}));
}

#[test]
fn a_halt_that_cannot_be_saved_says_so_and_still_withdraws_the_offer() {
    let case = Case::new(body());
    assert!(case.service.check().ok);
    fs::create_dir_all(case.staging(HALT)).unwrap();
    case.halt();
    assert_eq!(case.refused_check(), "update_halt_persistence_failed");
    assert_eq!(case.state("status"), "recovery-required");
    assert_eq!(case.service.status_json()["available"], false);
    assert!(!case.service.download().ok);
    assert_eq!(case.service.clear().error.as_deref(), Some("no_update_candidate"));
    assert_eq!(case.publisher.installer_reads(), 0);
}

#[test]
fn an_invalid_offer_never_lifts_a_halt() {
    let case = Case::new(body());
    case.halt();
    case.refused_check();
    let mut invalid = newer("1.3.0");
    invalid["installer"]["sha512"] = json!("bad");
    case.publisher.publish(invalid);
    assert_eq!(case.refused_check(), "update_feed_invalid");
    assert!(case.staging(HALT).exists());
    case.publisher.publish(newer("1.3.0"));
    assert!(case.service.check().ok);
    assert!(!case.staging(HALT).exists());
}

#[test]
fn a_new_offer_waits_until_every_withdrawn_installer_is_gone() {
    let case = Case::new(body()).ready();
    let second = case.root.0.join("second-name.exe");
    fs::hard_link(case.staged(INSTALLER), &second).unwrap();
    case.halt();
    case.refused_check();
    case.publisher.publish(newer("1.3.0"));
    assert_eq!(case.refused_check(), "update_halt_persistence_failed");
    assert!(case.staging(HALT).exists());
    assert!(!case.service.download().ok);
    assert_eq!(case.service.status_json()["available"], false);

    fs::remove_file(second).unwrap();
    assert!(case.service.check().ok);
    assert!(!case.staging(HALT).exists() && !case.staging("1.2.0").exists());
    assert_eq!(case.state("latestVersion"), "1.3.0");
    assert_eq!(case.state("status"), "available");
}

#[cfg(unix)]
#[test]
fn neither_the_halt_nor_the_cleanup_follows_a_planted_link() {
    use std::os::unix::fs::symlink;
    let case = Case::new(body());
    let outside = case.root.0.join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("notes.txt"), b"keep me").unwrap();
    fs::create_dir_all(case.staging("")).unwrap();
    symlink(outside.join("notes.txt"), case.staging("update-publisher-halt.json.tmp")).unwrap();
    case.halt();
    assert_eq!(case.refused_check(), "update_halted_by_publisher");
    assert_eq!(fs::read(outside.join("notes.txt")).unwrap(), b"keep me");

    // The withdrawn version is a link to a folder that is not ours.
    symlink(&outside, case.staging("1.1.0")).unwrap();
    case.publisher.publish(newer("1.3.0"));
    assert_eq!(case.refused_check(), "update_halt_persistence_failed");
    assert_eq!(names(&outside), ["notes.txt"]);

    // And so is the marker itself.
    fs::remove_file(case.staging(HALT)).unwrap();
    symlink(outside.join("notes.txt"), case.staging(HALT)).unwrap();
    let mut halted = newer("1.3.0");
    halted["updatesHalted"] = json!(true);
    case.publisher.publish(halted);
    assert_eq!(case.refused_check(), "update_halt_persistence_failed");
    assert_eq!(fs::read(outside.join("notes.txt")).unwrap(), b"keep me");
}

// The installer rebuilt from the one already on the computer.

/// Two parts of 64 KiB; the installer on the computer already holds the first.
fn rebuilt(change: impl FnOnce(&Root, &mut Publisher, &mut UpdateConfig, &[u8])) -> (Case, Vec<u8>) {
    let parts = [vec![b'a'; 65536], vec![b'b'; 65536]];
    let target = parts.concat();
    let hash = |bytes: &[u8]| format!("{:x}", Sha256::digest(bytes));
    let mut document = body();
    document["installer"]["sizeBytes"] = json!(target.len());
    document["installer"]["sha512"] = json!(STANDARD.encode(Sha512::digest(&target)));
    document["installerFiles"] = json!({
        "schema": "codevalanche.installer-files@1",
        "chunkSize": 65536,
        "files": parts.iter().map(|part| json!({"sha256":hash(part),"sizeBytes":part.len()})).collect::<Vec<_>>(),
    });
    let root = Root::new();
    let base = root.0.join("base.exe");
    fs::write(&base, &parts[0]).unwrap();
    let mut publisher = Publisher::new(Feed::Signed(sign(document).0), &target);
    publisher.parts = parts.iter().map(|part| (hash(part), part.clone())).collect();
    let mut configuration = config(&root);
    configuration.experimental_installer_files =
        Some(InstallerFilesConfig { enabled: true, base_installer_path: base });
    change(&root, &mut publisher, &mut configuration, &target);
    let case = Case::start(root, Arc::new(publisher), move |current| *current = configuration);
    (case, target)
}

#[test]
fn a_kept_partial_is_continued_and_never_overwritten_by_a_rebuilt_installer() {
    let (case, target) = rebuilt(|root, _, _, target| {
        fs::create_dir_all(root.0.join("updates/1.2.0")).unwrap();
        fs::write(root.0.join("updates/1.2.0/installer.part"), &target[..70_000]).unwrap();
    });
    let case = case.ready();
    assert_eq!(fs::read(case.staged(INSTALLER)).unwrap(), target);
    assert_eq!(case.publisher.count(|url| url.contains(".chunks/")), 0);
    let asked = case.publisher.asked.lock().unwrap();
    assert_eq!(asked.last().unwrap().headers["Range"], "bytes=70000-");
}

#[test]
fn a_base_with_a_second_name_is_never_used() {
    let (case, target) = rebuilt(|root, _, _, _| {
        fs::hard_link(root.0.join("base.exe"), root.0.join("second-name.exe")).unwrap();
    });
    let case = case.ready();
    assert_eq!(fs::read(case.staged(INSTALLER)).unwrap(), target);
    assert_eq!(case.publisher.count(|url| url.contains(".chunks/")), 0);
    assert_eq!(case.publisher.installer_reads(), 1);
}

#[cfg(unix)]
#[test]
fn a_base_that_is_a_link_is_never_used() {
    let (case, target) = rebuilt(|root, _, configuration, _| {
        let link = root.0.join("link.exe");
        std::os::unix::fs::symlink(root.0.join("base.exe"), &link).unwrap();
        configuration.experimental_installer_files.as_mut().unwrap().base_installer_path = link;
    });
    let case = case.ready();
    assert_eq!(fs::read(case.staged(INSTALLER)).unwrap(), target);
    assert_eq!(case.publisher.count(|url| url.contains(".chunks/")), 0);
    assert_eq!(case.publisher.installer_reads(), 1);
}

#[test]
fn a_part_cut_short_is_thrown_away_and_the_whole_installer_is_downloaded() {
    let (case, target) = rebuilt(|_, publisher, _, _| {
        for part in publisher.parts.values_mut() {
            part.truncate(17);
        }
    });
    let case = case.ready();
    assert_eq!(fs::read(case.staged(INSTALLER)).unwrap(), target);
    assert_eq!(case.publisher.count(|url| url.contains(".chunks/")), 1);
    assert_eq!(case.publisher.installer_reads(), 1);
    assert_eq!(names(&case.staging("1.2.0")), [INSTALLER, "download.json"]);
}

// Who listens.

#[test]
fn a_broken_listener_stops_neither_the_others_nor_the_update() {
    let case = Case::new(body());
    let _broken = case.service.subscribe(Arc::new(|_| panic!("a listener of this test fails")));
    let seen = Arc::new(Mutex::new(vec![]));
    let output = seen.clone();
    let _second = case
        .service
        .subscribe(Arc::new(move |state| output.lock().unwrap().push(state["status"].clone())));
    let case = case.ready();
    assert_eq!(seen.lock().unwrap().last().unwrap(), "ready_to_install");
    assert_eq!(fs::read(case.staged(INSTALLER)).unwrap(), PAYLOAD);
}
