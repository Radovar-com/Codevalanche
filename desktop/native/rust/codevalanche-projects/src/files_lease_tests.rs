//! Releases whose record cannot be deleted, forced on every platform.
use super::*;
use std::{
    cell::Cell,
    collections::BTreeMap,
    sync::atomic::{AtomicUsize, Ordering},
};
thread_local! {
    /// How many more times this thread cannot delete a record.
    static DENY_DELETE: Cell<usize> = const { Cell::new(0) };
}
const ALWAYS: usize = usize::MAX;
pub(super) fn deletion_denied() -> bool {
    let left = DENY_DELETE.get();
    DENY_DELETE.set(if left == ALWAYS { ALWAYS } else { left.saturating_sub(1) });
    left > 0
}

fn setup() -> (tempfile::TempDir, ProjectsContext, Value) {
    let parent = std::env::var_os("FN1_TEST_ROOT").expect("FN1_TEST_ROOT must name owned test storage");
    let temp = tempfile::tempdir_in(parent).unwrap();
    let ctx = ProjectsContext {
        storage_root: temp.path().join("storage"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: "2026-10-28T00:00:00.000Z".into(),
        authorization: None,
    };
    let root = ctx.workspace_dir("fixture").unwrap();
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    let manifest = json!({"id":"fixture","tenantId":"fixture","ownerId":"owner","rootDir":root,"name":"Fixture","slug":"fixture","templateId":"general_code_project","fidelityMode":"exact","brief":null,"createdAt":ctx.now,"updatedAt":ctx.now,"gitInitialized":false,"gitManagement":"codevalanche"});
    fs::write_json(&root.join(".creator/workspace.json"), &manifest).unwrap();
    (temp, ctx, manifest)
}
fn record(ctx: &ProjectsContext, m: &Value) -> PathBuf {
    ctx.metadata_root(m).unwrap().join(".creator/workspace.lease.json")
}
/// Saves a new file, and requires success and exactly its bytes.
fn save(ctx: &ProjectsContext, m: &Value, name: &str) {
    let content = format!("{name}\n");
    let saved = crate::files::handle(
        ctx, m, "PUT", "files", &BTreeMap::new(),
        &json!({"path":name,"content":content,"expectedPreviousContentSha256":"absent"}),
    );
    if let Err(error) = saved {
        panic!("{name} was refused: {}", error.message);
    }
    assert_eq!(std::fs::read(ctx.root(m).unwrap().join(name)).unwrap(), content.as_bytes());
}

#[test]
fn a_save_whose_record_stays_succeeds_and_the_next_one_takes_it_back() {
    let (_temp, ctx, m) = setup();
    DENY_DELETE.set(ALWAYS);
    let started = Instant::now();
    save(&ctx, &m, "first.txt");
    assert!(started.elapsed() >= RELEASE_RETRY, "the release gave up early");
    assert!(record(&ctx, &m).exists());
    DENY_DELETE.set(0);
    save(&ctx, &m, "second.txt");
    assert!(!record(&ctx, &m).exists());
}

/// A scanner that opened the record lets it go after a moment.
#[test]
fn a_brief_hold_on_the_record_does_not_fail_the_release() {
    let (_temp, ctx, m) = setup();
    let lease = DirectoryLease::workspace(&ctx, &m).unwrap();
    DENY_DELETE.set(10);
    if let Err(error) = lease.finish() {
        panic!("the release failed: {}", error.message);
    }
    assert_eq!(DENY_DELETE.get(), 0);
    assert!(!record(&ctx, &m).exists());
}

#[test]
fn a_holder_that_panics_ends_its_lease() {
    let (_temp, ctx, m) = setup();
    DENY_DELETE.set(ALWAYS);
    let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _lease = DirectoryLease::workspace(&ctx, &m).unwrap();
        panic!("a holder fails");
    }));
    assert!(panicked.is_err());
    DENY_DELETE.set(0);
    assert!(record(&ctx, &m).exists());
    save(&ctx, &m, "after.txt");
    assert!(!record(&ctx, &m).exists());
}

#[test]
fn a_missing_or_foreign_record_at_release_is_not_a_leftover() {
    let (_temp, ctx, m) = setup();
    let lease = DirectoryLease::workspace(&ctx, &m).unwrap();
    std::fs::remove_file(record(&ctx, &m)).unwrap();
    assert!(matches!(lease.finish_classified(), Err(LeaseReleaseError::Uncertain(_))));
    let lease = DirectoryLease::workspace(&ctx, &m).unwrap();
    fs::write_json(&record(&ctx, &m), &json!({"v":1,"ownerId":"another"})).unwrap();
    assert!(matches!(lease.finish_classified(), Err(LeaseReleaseError::Uncertain(_))));
    assert_eq!(fs::read_json(&record(&ctx, &m)).unwrap()["ownerId"], "another");
}

#[test]
fn savers_whose_releases_fail_never_overlap() {
    let (_temp, ctx, m) = setup();
    let (inside, refused, savers) = (AtomicUsize::new(0), AtomicUsize::new(0), AtomicUsize::new(2));
    let deadline = Instant::now() + Duration::from_secs(120);
    thread::scope(|scope| {
        for _ in 0..2 {
            scope.spawn(|| {
                DENY_DELETE.set(ALWAYS);
                for _ in 0..2 {
                    let lease = loop {
                        match DirectoryLease::workspace(&ctx, &m) {
                            Ok(lease) => break lease,
                            Err(error) => assert!(Instant::now() < deadline, "{}", error.message),
                        }
                        refused.fetch_add(1, Ordering::SeqCst);
                        thread::yield_now();
                    };
                    assert_eq!(inside.fetch_add(1, Ordering::SeqCst), 0);
                    // Held until the other saver, if it still has work, was refused once.
                    let before = refused.load(Ordering::SeqCst);
                    while savers.load(Ordering::SeqCst) == 2 && refused.load(Ordering::SeqCst) == before {
                        assert!(Instant::now() < deadline, "the other saver never tried");
                        thread::yield_now();
                    }
                    inside.fetch_sub(1, Ordering::SeqCst);
                    // Not always `CleanupOnly`: the other saver's lease file can
                    // appear while this release checks the folder it let go of.
                    assert!(lease.finish_classified().is_err());
                }
                savers.fetch_sub(1, Ordering::SeqCst);
            });
        }
    });
    assert!(record(&ctx, &m).exists());
    save(&ctx, &m, "after.txt");
    assert!(!record(&ctx, &m).exists());
}
